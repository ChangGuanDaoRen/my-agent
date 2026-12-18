// 极简 CDP 客户端：无第三方依赖，只够跑界面冒烟与交互回归。
// Node 26 自带 fetch 与 WebSocket。
//
// 浏览器纪律（2026-12-18）：
//   - 只连接 agent-browser 规定的共享 Chrome：CDP http://127.0.0.1:9235（同一 profile，用户与所有 Agent 共用）。
//   - 这里不启动任何浏览器、不用临时 profile、不提供 Edge/Chromium 回退，也绝不调用 Browser.close / quit。
//   - 每个脚本只创建自己的测试标签页（/json/new），结束时只关闭自己创建的那些标签（/json/close/<id>）。
//   - 连不上 CDP 就明确报 CHROME_CDP_UNAVAILABLE，由调用方报告「浏览器验收未完成」，不换浏览器。
import net from 'node:net';

export const DEFAULT_CDP_ENDPOINT = 'http://127.0.0.1:9235';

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

/** 本地 CDP HTTP 都要有界等待：调试口异常时可能「接受连接但不回包」，没有超时会把冒烟流程挂死。 */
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

function baseOf(browser) {
  if (browser?.endpoint) return String(browser.endpoint).replace(/\/+$/, '');
  return `http://127.0.0.1:${browser?.port}`;
}

/** 关掉一个页签（best effort，失败不抛）。 */
async function closeTarget(browser, targetId) {
  try {
    await fetchBounded(`${baseOf(browser)}/json/close/${targetId}`, { timeoutMs: 3000 });
  } catch { /* 标签可能已经关掉 */ }
}

/**
 * 连接共享 Chrome 的 CDP 端点（只读探活）。连不上直接抛 CHROME_CDP_UNAVAILABLE；
 * 不提供任何其他浏览器或临时 profile 的回退路径。
 * 返回的 browser.close() 只关闭本连接创建过的测试标签页，不会退出浏览器。
 */
export async function connectBrowser({ endpoint = process.env.MY_AGENT_CDP_ENDPOINT ?? DEFAULT_CDP_ENDPOINT, timeoutMs = 4000 } = {}) {
  const base = String(endpoint).replace(/\/+$/, '');
  let info;
  try {
    info = await fetchJsonBounded(`${base}/json/version`, { timeoutMs });
  } catch (error) {
    throw new Error(`CHROME_CDP_UNAVAILABLE:共享 Chrome 的 CDP 连不上（${base}）：${error.message}。只使用 agent-browser 的 Chrome（同一 profile，CDP 9235），不切换 Edge/其他浏览器/临时 profile；请先启动共享 Chrome。`);
  }
  let port = 0;
  try { port = Number(new URL(base).port) || 0; } catch { /* 端口未知就按 endpoint 走 */ }
  const createdTargets = new Set();
  const notes = [];
  let closing = null;
  const browser = {
    endpoint: base,
    port,
    info,
    createdTargets,
    diagnostics: () => ({
      endpoint: base,
      browser: info?.Browser ?? '',
      protocolVersion: info?.protocolVersion ?? '',
      createdTabs: [...createdTargets],
      notes: [...notes],
    }),
    close: () => {
      if (closing) return closing;
      closing = (async () => {
        const closedTabs = [];
        for (const id of [...createdTargets]) {
          await closeTarget(browser, id);
          createdTargets.delete(id);
          closedTabs.push(id);
        }
        return { closed: true, closedTabs, browserClosed: false, note: '只关闭本脚本自己创建的标签页，不退出共享 Chrome' };
      })();
      return closing;
    },
  };
  return browser;
}

/**
 * 开一个页签并导航到 url，返回可反复求值的会话（同一页，不重开）。
 * 只创建并关闭自己的标签页：target.id 记进 browser.createdTargets，cleanup 时只 close 这一个。
 *
 * 请求生命周期：每个请求都有自己的超时定时器，结束时（成功/失败/超时）从 pending 里删掉并清定时器；
 * WebSocket 关闭或出错时，把所有还没完成的请求一次性拒绝。请求只可能落定一次。
 */
export async function openPage(browser, url, { timeoutMs = 20000, httpTimeoutMs = 5000 } = {}) {
  const target = await fetchJsonBounded(`${baseOf(browser)}/json/new`, {
    method: 'PUT', timeoutMs: httpTimeoutMs,
  }).catch((error) => { throw new Error(`开页失败：${error.message}`); });
  if (!target?.webSocketDebuggerUrl) throw new Error(`开页失败：${JSON.stringify(target).slice(0, 200)}`);
  try { browser?.createdTargets?.add(target.id); } catch { /* 外部传入的假 browser 可能没有集合 */ }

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
    try { browser?.createdTargets?.delete(target.id); } catch { /* ignore */ }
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
    // 新导航还没提交时会立刻「完成」，然后对着旧页面求值。要求三件事同时成立：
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
      targetId: target.id,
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

/** 一次性求值：开一个页、跑一段、关掉（只关自己开的那一页）。 */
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

function normalizeUrl(raw) {
  try {
    const url = new URL(raw);
    url.hash = '';
    return url.href.replace(/\/$/, '');
  } catch {
    return String(raw ?? '');
  }
}

// 仅测试用：暴露有界请求与关页，方便用假 CDP 断言超时与清理语义。生产代码不引用。
export const __test = { fetchBounded, closeTarget };
