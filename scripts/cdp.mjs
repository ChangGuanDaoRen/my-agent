// 极简 CDP 客户端：无第三方依赖，只够跑界面冒烟（起无头 Edge、开页、导航、求值、关页）。
// Node 26 自带 fetch 与 WebSocket。
//
// 这一版重点修的是「进程与请求的生命周期」：
//   - 端口不再由我们先 bind 再放掉（那是 TOCTOU）：交给浏览器自己分配，读它写的
//     DevToolsActivePort 文件拿真实端口；
//   - 浏览器启动失败 / 启动即退出 / 超时，都要立刻失败并清理临时 profile，不留垃圾目录；
//   - 关闭时要等进程真的退出再删 profile，删不掉要给出诊断，不能静默吞掉；
//   - 每个 CDP 请求有自己的超时与清理，WebSocket 关闭/出错时把所有 pending 一次性拒绝，
//     请求只可能完成一次，不会永远挂着。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// 浏览器可执行文件：优先环境变量，其次按平台找常见安装位置，最后交给 PATH。
// 为什么不再写死一条 Windows 路径：写死之后换台机器 / 换平台就只会报「无头浏览器没起来」，
// 而真正原因是路径不对，不是浏览器坏了。
// 候选顺序：显式环境变量 > 平台常见位置。Linux 优先 Chrome/Chromium，Edge 放后面：
// GitHub ubuntu-latest 上可能存在 /usr/bin/microsoft-edge 但受 runner 环境限制无法开放 CDP 端口，
// 直接选它会把真浏览器集成测试拖成 20s 超时；明确有可用 Chrome 时先用它。
export const CDP_CANDIDATES = process.platform === 'win32'
  ? [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    ]
  : [
      process.env.CHROME_PATH,
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
    ].filter(Boolean);

export const CANDIDATES = CDP_CANDIDATES;
export const EDGE = process.env.MY_UI_EDGE ?? CANDIDATES[0];

async function isExecutableFile(file) {
  if (!file) return false;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return false;
    await fs.access(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 本地 CDP HTTP（/json/version、/json/new、/json/close）都要有界等待：
 * 浏览器调试口异常时可能「接受连接但不回包」，没有超时就会把整个冒烟流程挂死。
 */
async function fetchBounded(url, { method = 'GET', timeoutMs = 5000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetch(url, { method, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`CDP_HTTP_TIMEOUT:${method} ${url}（${timeoutMs}ms 无响应）`);
    }
    throw new Error(`CDP_HTTP_FAILED:${method} ${url}：${error?.message ?? error}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonBounded(url, options = {}) {
  const response = await fetchBounded(url, options);
  if (!response.ok) throw new Error(`CDP_HTTP_STATUS:${url} → HTTP ${response.status}`);
  return response.json();
}

/**
 * 找出第一个真的能用的浏览器；找不到返回 null（由调用方明确报路径或跳过集成测试）。
 * 显式 MY_UI_EDGE 指错文件时仍然抛错（用户配置错误，不该静默跳过）。
 */
export async function resolveBrowser() {
  const asked = process.env.MY_UI_EDGE;
  if (asked) {
    if (await isExecutableFile(asked)) return asked;
    throw new Error(`MY_UI_EDGE 指的文件不存在或不可执行：${asked}`);
  }
  for (const candidate of CANDIDATES) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** 供测试/诊断：当前平台检查过的候选浏览器路径。 */
export function browserCandidates() {
  return [...CANDIDATES];
}

/** 通过 CDP Browser.close 优雅关闭浏览器（失败/超时只忽略，后面仍有进程 kill 兜底）。 */
async function requestBrowserClose(port, timeoutMs = 1500) {
  let ws = null;
  let timer = null;
  try {
    const info = await fetchJsonBounded(`http://127.0.0.1:${port}/json/version`, { timeoutMs: 1000 });
    const wsUrl = info?.webSocketDebuggerUrl;
    if (typeof wsUrl !== 'string' || wsUrl === '') return false;
    await new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => { if (!settled) { settled = true; resolve(ok); } };
      timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        try { ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); } catch { /* ignore */ }
        setTimeout(() => finish(true), 150);
      };
      ws.onerror = () => finish(false);
      ws.onclose = () => finish(true);
    });
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    try { ws?.close(); } catch { /* ignore */ }
  }
}

/**
 * 进程退出的权威记录：在 spawn 之后立刻挂监听，避免「退出已经发生、后注册的监听取不到」。
 * 只能靠 exitCode 判活是不够的：被信号杀掉的进程 exitCode 为 null、signalCode 才有值。
 */
function trackExit(child) {
  const state = { settled: false, code: null, signal: null, at: null };
  const promise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      state.settled = true;
      state.code = code ?? null;
      state.signal = signal ?? null;
      state.at = Date.now();
      resolve({ code: state.code, signal: state.signal });
    });
  });
  // 有些平台/情形下 'exit' 之后还会来 'close'：这里只记第一次，不重复落定。
  child.once('error', (error) => {
    state.spawnError = error;
  });
  return { state, promise };
}

/** 是否已经退出：exitCode 与 signalCode 都要看（被信号杀掉时 exitCode 是 null）。 */
function hasExited(child, exitState) {
  if (exitState?.settled) return true;
  if (!child) return true;
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * 等进程退出（有上限）；退不掉再强杀一次并如实报告。
 * 返回 { exited, code, signal, forced, alreadyExited }：
 *   exited=false 表示「确认没退出」——调用方不能把它当成已结束。
 */
function killProcessTree(child) {
  if (!child || !child.pid) return;
  try { child.kill(); } catch { /* 可能刚好退出 */ }
  if (process.platform !== 'win32') return;
  // Windows 上只 kill 主进程可能留下子进程占着 profile 句柄；用系统命令按 pid 清整棵树。
  try {
    const r = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    r.on('error', () => {});
    r.unref?.();
  } catch { /* ignore */ }
}

async function stopChild(child, { exitTimeoutMs = 4000, killTimeoutMs = 2000, exit } = {}) {
  if (!child) return { exited: true, code: null, signal: null, forced: false, alreadyExited: true };
  const tracked = exit ?? trackExit(child);
  if (hasExited(child, tracked.state)) {
    return {
      exited: true,
      code: tracked.state.code ?? child.exitCode ?? null,
      signal: tracked.state.signal ?? child.signalCode ?? null,
      forced: false,
      alreadyExited: true,
    };
  }
  killProcessTree(child);
  const first = await Promise.race([tracked.promise, sleep(exitTimeoutMs).then(() => null)]);
  if (first) return { exited: true, code: first.code, signal: first.signal, forced: false, alreadyExited: false };
  if (hasExited(child, tracked.state)) {
    return { exited: true, code: tracked.state.code ?? null, signal: tracked.state.signal ?? null, forced: false, alreadyExited: false };
  }
  killProcessTree(child);
  const second = await Promise.race([tracked.promise, sleep(killTimeoutMs).then(() => null)]);
  if (second) return { exited: true, code: second.code, signal: second.signal, forced: true, alreadyExited: false };
  if (hasExited(child, tracked.state)) {
    return { exited: true, code: tracked.state.code ?? null, signal: tracked.state.signal ?? null, forced: true, alreadyExited: false };
  }
  return { exited: false, code: child.exitCode ?? null, signal: child.signalCode ?? null, forced: true, alreadyExited: false };
}

/** 删临时 profile：Windows 上刚退出的进程可能还占着句柄，所以要重试几次。 */
async function removeProfile(profile, { attempts = 6, baseDelayMs = 120 } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 2 });
      return { ok: true };
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      await sleep(baseDelayMs * attempt);
    }
  }
  return { ok: false, error: `${lastError?.code ?? ''} ${lastError?.message ?? lastError}`.trim() };
}

/**
 * 收尾：确认进程退出 → 删 profile。
 * 三条硬规矩：
 *   1. 进程**没确认退出**时不得返回 closed:true，也不得删 profile（它可能还在写）；
 *   2. 退出原因要如实区分：正常退出 / 被信号退出 / 需要强杀 / 确认没退出；
 *   3. profile 删不掉要留下可诊断的原因，不静默吞。
 */
async function finalizeClose({ child, exit, profile, notes = [], describe = () => '浏览器进程' }) {
  const stopped = child ? await stopChild(child, { exit }) : { exited: true, code: null, signal: null, forced: false, alreadyExited: true };
  if (!stopped.exited) {
    notes.push(`${describe()} 没能在超时内退出（pid=${child?.pid ?? '?'}），profile 保留在 ${profile}`);
    console.warn(`[cdp] ${describe()} 未确认退出，已保留 profile：${profile}`);
    return {
      closed: false,
      exited: false,
      forced: stopped.forced,
      code: stopped.code,
      signal: stopped.signal,
      profileRemoved: false,
      profileKept: true,
      notes: [...notes],
    };
  }
  if (stopped.forced) notes.push(`${describe()} 需要强杀才退出`);
  else if (stopped.signal) notes.push(`${describe()} 被信号 ${stopped.signal} 结束`);
  const removed = await removeProfile(profile);
  if (!removed.ok) {
    notes.push(`临时 profile 删除失败：${removed.error}`);
    console.warn(`[cdp] 临时 profile 删除失败（${profile}）：${removed.error}`);
  }
  return {
    closed: true,
    exited: true,
    forced: stopped.forced,
    code: stopped.code,
    signal: stopped.signal,
    profileRemoved: removed.ok,
    profileKept: false,
    notes: [...notes],
  };
}

/**
 * 起一个无头浏览器。
 * 返回 { port, executable, profile, start, close(), diagnostics() }。
 * close() 幂等：等进程退出 → 删 profile → 删不掉就在 diagnostics 里留原因并 console.warn。
 */
export async function launchBrowser({ timeoutMs = 20000 } = {}) {
  const executable = await resolveBrowser();
  if (executable === null) {
    throw new Error(`找不到可用浏览器（试过：${CANDIDATES.join('、')}）；用 MY_UI_EDGE 指定路径`);
  }

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'my-ui-profile-'));
  const notes = [];
  let child = null;
  let spawnError = null;
  let exit = null; // trackExit 的结果：catch 里也要用（启动失败同样要确认退出再删 profile）
  try {
    child = spawn(executable, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--mute-audio',
      // 容器 / CI 里常以 root 跑，不加这两个 Chrome 直接退；桌面上加也无害
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      // 端口交给浏览器分配：先 bind 再放掉会有 TOCTOU 窗口，别的进程可能正好抢走。
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    // 不因为「这个浏览器还活着」而拖住事件循环：面板自己有 HTTP 服务撑着，
    // 而测试/脚本里一个漏关的浏览器会让进程永远退不出去（CI 上表现为作业挂死）。
    child.unref?.();

    // spawn 失败（ENOENT / EACCES / ENOEXEC）是异步事件；不接住会变成未捕获异常把整个进程带走。
    child.once('error', (error) => { spawnError = error; });
    // 退出状态从这一刻开始记录：后面不论谁先来（close 调用 / 外部信号）都能拿到准确结果
    exit = trackExit(child);
    const exitInfo = exit.promise;

    const portFile = path.join(profile, 'DevToolsActivePort');
    const deadline = Date.now() + timeoutMs;
    let port = null;
    for (;;) {
      if (spawnError) {
        throw new Error(`浏览器启动失败（${executable}）：${spawnError.code ?? ''} ${spawnError.message}`.trim());
      }
      const exited = await Promise.race([exitInfo, sleep(100).then(() => null)]);
      if (exited) {
        throw new Error(`浏览器启动即退出（${executable}，code=${exited.code} signal=${exited.signal}）`);
      }
      try {
        const text = await fs.readFile(portFile, 'utf8');
        const first = text.split('\n')[0].trim();
        if (/^\d+$/.test(first) && Number(first) > 0) { port = Number(first); break; }
      } catch { /* 还没写出来 */ }
      if (Date.now() > deadline) {
        throw new Error(`浏览器没在 ${timeoutMs}ms 内报出 CDP 端口（${executable}；profile=${profile}）`);
      }
    }

    // 端口有了再探一次 /json/version：这一步失败说明浏览器活着但调试口不通
    try {
      const response = await fetchBounded(`http://127.0.0.1:${port}/json/version`, { timeoutMs: 5000 });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      throw new Error(`CDP 端口 ${port} 不通：${error?.message ?? error}`);
    }

    let closing = null;
    const browser = {
      port,
      executable,
      profile,
      start: Date.now(),
      diagnostics: () => ({ executable, profile, pid: child.pid, notes: [...notes], exited: exit.state }),
      close: () => {
        if (closing) return closing; // 幂等：重复调用不重复清理
        closing = (async () => {
          // 先尝试标准 CDP 优雅退出，避免 Windows 上直接 TerminateProcess 留下未释放的句柄/子进程。
          await requestBrowserClose(port).catch(() => {});
          return finalizeClose({
            child, exit, profile, notes,
            describe: () => `浏览器进程 ${child.pid}`,
          });
        })();
        return closing;
      },
    };

    return browser;
  } catch (caught) {
    // spawn 也可能**同步**抛错（Windows 上给一个不是有效 PE 的文件就报 'spawn UNKNOWN'），
    // 那种错误里没有路径信息，直接透出去只会看到一句「spawn UNKNOWN」，查不到是哪个程序。
    const error = caught && /^spawn\b/.test(String(caught.message))
      ? new Error(`浏览器启动失败（${executable}）：${caught.code ?? ''} ${caught.message}`.trim())
      : caught;
    // 启动失败：先确认进程真的退出，再清 profile。
    // 进程没确认退出时不能删 profile——它可能还在写那个目录（删了会造成半删状态）。
    const finalize = await finalizeClose({
      child: spawnError ? null : child,
      exit,
      profile,
      notes,
      describe: () => `启动失败的浏览器进程 ${child?.pid ?? '?'}`,
    });
    if (!finalize.exited) error.message += `；且浏览器进程（pid=${child?.pid}）未能退出，profile 已保留：${profile}`;
    else if (!finalize.profileRemoved) error.message += `；临时 profile 未能删除（${profile}）：${finalize.notes.slice(-1).join('')}`;
    throw error;
  }
}

/** 关掉一个页签（best effort，失败不抛）。 */
async function closeTarget(browser, targetId) {
  try {
    // 有界等待：清理路径不能因为调试口卡住就一起卡死
    await fetchBounded(`http://127.0.0.1:${browser.port}/json/close/${targetId}`, { timeoutMs: 3000 });
  } catch { /* 浏览器可能已经没了 */ }
}

function normalizeUrl(raw) {
  try {
    const url = new URL(raw);
    url.hash = '';
    return url.href.replace(/\/$/, '');
  } catch {
    return String(raw ?? '');
  }
}

/**
 * 开一个页签并导航到 url，返回可反复求值的会话（同一页，不重开）。
 *
 * 请求生命周期：每个请求都有自己的超时定时器，结束时（成功/失败/超时）从 pending 里删掉并清定时器；
 * WebSocket 关闭或出错时，把所有还没完成的请求一次性拒绝。请求只可能落定一次。
 */
export async function openPage(browser, url, { timeoutMs = 20000, httpTimeoutMs = 5000 } = {}) {
  const target = await fetchJsonBounded(`http://127.0.0.1:${browser.port}/json/new`, {
    method: 'PUT', timeoutMs: httpTimeoutMs,
  }).catch((error) => { throw new Error(`开页失败：${error.message}`); });
  if (!target?.webSocketDebuggerUrl) throw new Error(`开页失败：${JSON.stringify(target).slice(0, 200)}`);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;
  let wsClosed = false;
  let pageClosed = false;
  const committedUrls = [];
  let loadEvents = 0;

  const failAll = (message) => {
    for (const [, entry] of pending) entry.settle(new Error(message));
    pending.clear();
  };

  const call = (method, params = {}, callTimeoutMs = 15000) => new Promise((resolve, reject) => {
    if (wsClosed || pageClosed) {
      reject(new Error(`CDP_CLOSED:${method}`));
      return;
    }
    const id = nextId;
    nextId += 1;
    let settled = false;
    const entry = {
      timer: null,
      settle: (error, value) => {
        if (settled) return;
        settled = true;
        if (entry.timer) clearTimeout(entry.timer);
        pending.delete(id);
        if (error) reject(error);
        else resolve(value);
      },
    };
    if (callTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        entry.settle(new Error(`CDP_TIMEOUT:${method}:${callTimeoutMs}ms`));
      }, callTimeoutMs);
      entry.timer.unref?.();
    }
    pending.set(id, entry);
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      entry.settle(error);
    }
  });

  // 事件（没有 id 的帧）单独处理：导航完成判断要用它们
  const onEvent = (data) => {
    if (data.method === 'Page.loadEventFired') loadEvents += 1;
    if (data.method === 'Page.frameNavigated' && data.params?.frame?.parentId === undefined) {
      const frameUrl = data.params?.frame?.url;
      if (typeof frameUrl === 'string' && frameUrl !== '') committedUrls.push(frameUrl);
    }
  };

  ws.onmessage = (message) => {
    let data = null;
    try { data = JSON.parse(String(message.data)); } catch { return; }
    if (data?.id === undefined || data?.id === null) { onEvent(data); return; }
    const entry = pending.get(data.id);
    if (!entry) return;
    if (data.error) {
      entry.settle(new Error(`CDP 错误：${data.error.message ?? JSON.stringify(data.error)}`));
      return;
    }
    if (data.result?.exceptionDetails) {
      const text = data.result.exceptionDetails.text
        ?? data.result.exceptionDetails.exception?.description
        ?? 'unknown';
      entry.settle(new Error(`页面脚本异常：${text}`));
      return;
    }
    entry.settle(null, data.result);
  };
  ws.onerror = () => {
    wsClosed = true;
    failAll('CDP_WS_ERROR:连接出错，未完成的请求已全部取消');
  };
  ws.onclose = () => {
    wsClosed = true;
    failAll('CDP_CLOSED:连接已关闭，未完成的请求已全部取消');
  };

  const cleanup = async () => {
    pageClosed = true;
    failAll('CDP_CLOSED:页面已关闭');
    try { ws.close(); } catch { /* 已经关了 */ }
    await closeTarget(browser, target.id);
  };

  try {
    // 握手：成功 / error / close / 超时四条路径，只能落定一次，且都要清定时器。
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(new Error('CDP_HANDSHAKE_TIMEOUT:WebSocket 未在 10s 内打开')), 10_000);
      timer.unref?.();
      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      }
      ws.onopen = () => finish(null);
      const prevError = ws.onerror;
      const prevClose = ws.onclose;
      ws.onerror = (event) => {
        finish(new Error(`CDP_HANDSHAKE_FAILED:${event?.message ?? 'WebSocket 握手失败'}`));
        prevError?.(event);
      };
      ws.onclose = (event) => {
        finish(new Error(`CDP_HANDSHAKE_CLOSED:握手期间连接被关闭（code=${event?.code ?? '?'}）`));
        prevClose?.(event);
      };
    });

    await call('Page.enable', {}, 10_000);
    const nav = await call('Page.navigate', { url }, 15_000);
    if (nav?.errorText) throw new Error(`CDP_NAV_FAILED:${nav.errorText}（${url}）`);

    // 导航完成：不能只看 document.readyState === 'complete'——旧页面本来就是 complete，
    // 新导航还没提交时会立刻「完成」，然后对着旧页面求值。这里要求三件事同时成立：
    //   1) 导航之后真的收到过 loadEventFired；
    //   2) 当前 readyState 是 complete；
    //   3) 当前 href 是本次请求的地址或某个已经提交的地址（重定向后就是后者）。
    const expected = normalizeUrl(url);
    const deadline = Date.now() + timeoutMs;
    let last = null;
    for (;;) {
      if (wsClosed || pageClosed) throw new Error('CDP_CLOSED:等待页面加载时连接被关闭');
      try {
        const state = await call('Runtime.evaluate', {
          expression: '({ href: location.href, readyState: document.readyState })',
          returnByValue: true,
        }, 5000);
        last = state?.result?.value ?? null;
      } catch (error) {
        // 导航过程中执行上下文会被销毁，这是预期的，等下一轮
        if (!/Execution context was destroyed|Cannot find context|CDP_TIMEOUT/.test(String(error.message))) throw error;
      }
      const href = typeof last?.href === 'string' ? normalizeUrl(last.href) : '';
      const hrefOk = href !== '' && href !== 'about:blank'
        && (href === expected || committedUrls.some((item) => normalizeUrl(item) === href));
      if (loadEvents > 0 && last?.readyState === 'complete' && hrefOk) break;
      if (Date.now() > deadline) {
        throw new Error(`CDP_NAV_TIMEOUT:${url}（最后状态 href=${last?.href ?? '未知'} readyState=${last?.readyState ?? '未知'} load 事件 ${loadEvents} 次）`);
      }
      await sleep(120);
    }

    return {
      url,
      /** 直接发一个 CDP 命令（Emulation.setDeviceMetricsOverride 这类没有便捷封装的方法用它）。 */
      send: (method, params = {}) => call(method, params),
      /** 还没完成的 CDP 请求数（诊断与测试用；正常应当是 0） */
      pendingCount: () => pending.size,
      async evaluate(expression, { awaitPromise = true, timeoutMs: evalTimeout = 15000 } = {}) {
        const out = await call('Runtime.evaluate', {
          expression, awaitPromise, returnByValue: true, userGesture: true,
        }, evalTimeout);
        return out?.result?.value;
      },
      async close() {
        if (pageClosed) return;
        await cleanup();
      },
    };
  } catch (error) {
    // 导航失败 / 超时：把这一页连同连接一起收掉，不留下半开的 WebSocket
    await cleanup().catch(() => {});
    throw error;
  }
}

/** 一次性求值：开一个页、跑一段、关掉。 */
export async function evaluatePage(browser, url, expression, options = {}) {
  const page = await openPage(browser, url, options);
  try {
    return await page.evaluate(expression, options);
  } finally {
    await page.close().catch(() => {});
  }
}

/** 页签可能因为地址栏规范化而重建上下文：遇到 Execution context destroyed 就重开一次再试。 */
export async function evaluatePageRetry(browser, url, expression, options = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await evaluatePage(browser, url, expression, options);
    } catch (error) {
      lastError = error;
      if (!/Execution context was destroyed|Cannot find context/.test(String(error.message))) throw error;
      await sleep(300);
    }
  }
  throw lastError;
}

/** 等到选择器出现（最多 timeoutMs），返回它的 innerText；等不到返回空串。 */
export const waitForText = (selector, timeoutMs = 12000) => `(async () => {
  const started = Date.now();
  for (;;) {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (node) return (node.innerText || node.textContent || '').trim();
    if (Date.now() - started > ${timeoutMs}) return '';
    await new Promise((r) => setTimeout(r, 120));
  }
})()`;

// 仅测试用：暴露进程收尾两个内部步骤，好在不依赖真实「不可杀进程」的情况下断言
// 「没确认退出就不删 profile」这类不变量。生产代码不引用。
export const __test = { stopChild, finalizeClose, trackExit, fetchBounded, closeTarget };
