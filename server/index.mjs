// my-agent 面板入口：静态页面 + /api 路由 + 首次种子。
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi } from './api.mjs';
import { attachEvents, poke } from './events.mjs';
import { MEMBERS, MCP_FILE, ensureDir, writeJson, createMember } from './store.mjs';
import { refreshModelCapabilities } from './models-live.mjs';
import { remoteIsLoopback, tokenFrom, tokenMatches, sameOrigin } from './auth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PUBLIC = path.join(ROOT, 'public');
const UPLOADS = path.join(ROOT, 'data', 'uploads');
// CSS 合并成一个请求：手机上走隧道时，少一个往返就是少几百毫秒（2026-12-11）
const BUNDLE_CSS = ['shell.css', 'ui.css', 'app.css', 'settings-page.css', 'polish.css'];
function cssBundle() {
  const files = BUNDLE_CSS.map((name) => path.join(PUBLIC, 'assets', name));
  let stamp = '';
  const parts = files.map((file) => {
    try {
      const stat = fs.statSync(file);
      stamp += `${stat.mtimeMs}-${stat.size};`;
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  });
  return { body: parts.join('\n'), etag: `"b${Buffer.from(stamp).toString('base64').replace(/[^a-z0-9]/gi, '').slice(0, 24)}"` };
}
// 默认只监听本机：面板能改委员、跑命令、读密钥，默认开给整个局域网等于把管理口交出去。
// 手机要走同一 WiFi 直连时，显式设 MY_AGENT_HOST=0.0.0.0 并且必须配 MY_AGENT_TOKEN；
// 走远程入口隧道不受影响（它从本机 127.0.0.1 连进来）。
const HOST = process.env.MY_AGENT_HOST || '127.0.0.1';
const PORT = Number(process.env.MY_AGENT_PANEL_PORT ?? 8790);
const TOKEN = String(process.env.MY_AGENT_TOKEN ?? '').trim();
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const BOUND_LOCAL = LOOPBACK_HOSTS.has(HOST);
if (!BOUND_LOCAL && TOKEN === '') {
  console.error(
    `[security] MY_AGENT_HOST=${HOST} 会把这个面板暴露给局域网，但没有配 MY_AGENT_TOKEN。\n` +
    '           这个面板没有登录体系，不能裸着开给别的机器。\n' +
    '           要么去掉 MY_AGENT_HOST（只给本机用），要么设一个足够长的 MY_AGENT_TOKEN 再启动。',
  );
  process.exit(1);
}
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ico': 'image/x-icon',
};

function sendFile(res, file, req, options = {}) {
  try {
    const stat = fs.statSync(file);
    const ext = path.extname(file);
    // ETag 默认用 mtime+size：文件一改就变，没改就 304，隧道上能省掉整份重传。
    let etag = `"${stat.mtimeMs.toString(36)}-${stat.size.toString(36)}"`;
    let body = null;
    if (ext === '.html') {
      // HTML 里的 /assets/*.css|js 会按文件 mtime 加 ?v=<mtime>；
      // ETag 必须跟着改写后的正文算，不能只看 HTML 文件本身，
      // 否则 CSS 改了、HTML 没改会返回 304，浏览器继续用旧 ?v 和旧 CSS。
      body = Buffer.from(String(fs.readFileSync(file)).replace(/"(\/assets\/[a-z0-9._-]+\.(?:css|js))"/g, (match, url) => {
        const name = path.basename(url);
        let version = '0';
        try {
          if (name === 'bundle.css') {
            version = String(Math.round(Math.max(...BUNDLE_CSS.map((f) => {
              try { return fs.statSync(path.join(PUBLIC, 'assets', f)).mtimeMs; } catch { return 0; }
            }))));
          } else {
            version = String(Math.round(fs.statSync(path.join(PUBLIC, 'assets', name)).mtimeMs));
          }
        } catch {}
        // 正则匹配的是带引号的那一段，所以替换时必须把开头的引号补回去；
        // 以前少了它，页面输出的是 href=/assets/bundle.css?v=123"（靠浏览器容错才能加载）。
        return `"${url}?v=${version}"`;
      }), 'utf8');
      etag = `"h${crypto.createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
    }
    if (req && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-cache' });
      res.end();
      return;
    }
    if (!body) body = fs.readFileSync(file);
    const download = options.download === true;
    const headers = {
      'content-type': download ? 'application/octet-stream' : (MIME[ext] ?? 'application/octet-stream'),
      'cache-control': 'no-cache',
      etag,
      'content-length': body.length,
    };
    // 附件只让图片内联显示；html/svg/js 一律当下载，避免上传的文件在面板同源执行脚本。
    if (download) headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`;
    res.writeHead(200, headers);
    res.end(body);
  } catch {
    if (!res.headersSent) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  }
}

/* ---------------- 访问控制 ---------------- */
// 只有「非本机来源 + 配了 TOKEN」才要令牌；本机（含远程入口隧道）不需要，保持一键启动不变。
function authorized(req, url) {
  if (TOKEN === '' || remoteIsLoopback(req.socket?.remoteAddress)) return true;
  return tokenMatches(tokenFrom(req, url), TOKEN);
}

// 局域网访问时的最小登录页：POST 令牌 → 种 cookie → 回首页。没有额外依赖，也没有前端框架。
const LOGIN_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>my-agent 登录</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#efebe0;color:#1f1e1b;font:16px/1.6 "SimSun","宋体",serif}
form{background:#fff;border-radius:16px;padding:24px 26px;box-shadow:0 0 0 .5px #d5cfbc,0 8px 30px rgba(31,30,27,.1);width:360px;max-width:calc(100vw - 32px)}
h1{font-size:18px;margin:0 0 6px}p{color:#87847a;font-size:13px;margin:0 0 16px}
input{width:100%;box-sizing:border-box;padding:9px 12px;border:1px solid #c5bfab;border-radius:10px;font:inherit}
button{margin-top:14px;width:100%;height:38px;border:0;border-radius:10px;background:#a14427;color:#fff;font:inherit;cursor:pointer}
.err{color:#b5473b;font-size:13px;margin-top:10px;min-height:18px}</style></head>
<body><form method="post" action="/api/login"><h1>my-agent 面板</h1><p>这台面板开了局域网访问，需要访问令牌。</p>
<input name="token" type="password" placeholder="MY_AGENT_TOKEN" autofocus autocomplete="current-password"><button type="submit">进入</button><div class="err"></div></form></body></html>`;

function sendLogin(res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(LOGIN_PAGE);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  // 登录请求本身不能要求令牌
  if (req.method === 'POST' && url.pathname === '/api/login') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const token = new URLSearchParams(raw).get('token') ?? '';
    if (tokenMatches(token, TOKEN)) {
      res.writeHead(303, {
        location: '/',
        'set-cookie': `my-agent-token=${encodeURIComponent(TOKEN)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
        'cache-control': 'no-store',
      });
      res.end();
    } else {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('令牌不对');
    }
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req.headers)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('跨站请求被拒');
    return;
  }
  if (!authorized(req, url)) {
    if (url.pathname.startsWith('/api/')) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '需要访问令牌（MY_AGENT_TOKEN）' }));
      return;
    }
    return sendLogin(res);
  }
  // 全局实时通道：一条 SSE，所有页面共用。
  if (req.method === 'GET' && url.pathname === '/api/events') return attachEvents(req, res, url);
  if (await handleApi(req, res, url)) {
    // 任何写操作都广播一条 state：别的页面（控制台、设置）据此重新拉数据。
    if (req.method !== 'GET' && req.method !== 'HEAD') poke('state', { path: url.pathname });
    return;
  }

  // HEAD 也放行：`curl -I` 与一些探活脚本会用它；Node 对 HEAD 本来就不发正文，只靠响应头。
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('method not allowed');
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') return sendFile(res, path.join(PUBLIC, 'index.html'), req);
  if (/^\/member\/[^/]+\/settings\/?$/.test(url.pathname)) return sendFile(res, path.join(PUBLIC, 'member-settings.html'), req);
  if (url.pathname.startsWith('/member/') || url.pathname === '/member') return sendFile(res, path.join(PUBLIC, 'member.html'), req);
  if (url.pathname === '/settings') return sendFile(res, path.join(PUBLIC, 'settings.html'), req);
  if (url.pathname === '/stats') return sendFile(res, path.join(PUBLIC, 'stats.html'), req);
  if (url.pathname === '/assets/bundle.css') {
    const { body, etag } = cssBundle();
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag, 'cache-control': 'no-cache' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', etag, 'cache-control': 'no-cache', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/fonts/')) {
    const file = path.resolve(PUBLIC, `.${url.pathname}`);
    if (!file.startsWith(PUBLIC + path.sep)) {
      res.writeHead(403); res.end('forbidden'); return;
    }
    return sendFile(res, file, req);
  }
  // 图片附件：只按文件名取，防目录穿越
  if (url.pathname.startsWith('/uploads/')) {
    const name = path.basename(url.pathname);
    if (!/^[A-Za-z0-9._-]+$/.test(name)) { res.writeHead(400); res.end('bad name'); return; }
    const inline = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(path.extname(name).toLowerCase());
    return sendFile(res, path.join(UPLOADS, name), req, inline ? {} : { download: true });
  }

  if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

ensureDir(MEMBERS);
if (!fs.existsSync(MCP_FILE)) writeJson(MCP_FILE, {});
if (fs.readdirSync(MEMBERS).length === 0) {
  createMember({ name: '委员A', kind: 'central', persona: '用户是委员长。你是中央委员 A，在 C:/agent/workspace 工作，可以读所有文件，只能写 C:/agent。只做被要求的事。' });
  createMember({ name: '委员B', kind: 'central', persona: '用户是委员长。你是中央委员 B，在 C:/agent/workspace 工作，可以读所有文件，只能写 C:/agent。只做被要求的事。' });
}

// 可选侧车：远程入口与隧道都由环境变量指路，没配就不启动；
// 起不来（端口被占、凭据缺失）只记一行日志，不影响本地面板。
const REMOTE_HOME = process.env.MY_AGENT_REMOTE_HOME ?? '';
const CLOUDFLARED = process.env.MY_AGENT_CLOUDFLARED ?? '';
const TUNNEL_NAME = process.env.MY_AGENT_TUNNEL_NAME ?? '';
let remoteChild = null;
let tunnelChild = null;
// 面板自己不用这两个进程也能跑：拿别的端口起一个实例做验证，或用 127.0.0.1 单机跑时，
// 不希望它去抢 8789、也不希望它把隧道拉起来。设 MY_AGENT_NO_SIDECARS=1 就只起面板本身。
const NO_SIDECARS = process.env.MY_AGENT_NO_SIDECARS === '1';

function startRemote() {
  if (NO_SIDECARS) {
    console.log('[remote] MY_AGENT_NO_SIDECARS=1，不随面板启动');
    return;
  }
  if (REMOTE_HOME === '' || !fs.existsSync(path.join(REMOTE_HOME, 'server.mjs'))) {
    console.log('[remote] 未配置远程入口，跳过');
    return;
  }
  try {
    remoteChild = spawn(process.execPath, [path.join(REMOTE_HOME, 'server.mjs')], {
      cwd: REMOTE_HOME,
      env: { ...process.env, MY_AGENT_HOME: ROOT },
      stdio: 'ignore',
      windowsHide: true,
    });
    remoteChild.on('error', (error) => {
      console.error(`[remote] 启动失败：${error.message}`);
      remoteChild = null;
    });
    remoteChild.on('exit', (code) => {
      console.log(`[remote] 退出 code=${code}`);
      remoteChild = null;
    });
    console.log('[remote] 已随面板启动：http://127.0.0.1:8789');
  } catch (error) {
    console.error(`[remote] 启动失败：${error.message}`);
  }
}

// 隧道也随面板走：否则面板起来了，手机上还是打不开。
function startTunnel() {
  if (NO_SIDECARS) {
    console.log('[tunnel] MY_AGENT_NO_SIDECARS=1，不随面板启动');
    return;
  }
  if (CLOUDFLARED === '' || TUNNEL_NAME === '' || !fs.existsSync(CLOUDFLARED)) {
    console.log('[tunnel] 未配置隧道，跳过');
    return;
  }
  try {
    tunnelChild = spawn(CLOUDFLARED, ['tunnel', 'run', TUNNEL_NAME], {
      cwd: path.dirname(CLOUDFLARED),
      stdio: 'ignore',
      windowsHide: true,
    });
    // spawn 找不到文件时不会 throw，而是异步 emit('error')；不接住会把整个面板拖崩。
    tunnelChild.on('error', (error) => {
      console.error(`[tunnel] 启动失败：${error.message}`);
      tunnelChild = null;
    });
    tunnelChild.on('exit', (code) => {
      console.log(`[tunnel] 退出 code=${code}`);
      tunnelChild = null;
    });
    console.log('[tunnel] 已随面板启动');
  } catch (error) {
    console.error(`[tunnel] 启动失败：${error.message}`);
  }
}

function stopRemote() {
  for (const child of [remoteChild, tunnelChild]) {
    if (child && child.exitCode === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
  }
}
// 关掉控制台窗口时 Windows 发的是 SIGHUP（2026-12-13 实测：node 收到 handler 并执行），
// 于是三种结束方式——Ctrl+C、结束任务、点 × 关窗——走同一条清理路径，不会留下孤立隧道。
process.on('exit', stopRemote);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => { stopRemote(); process.exit(0); });
}

server.on('error', (error) => {
  // 启动失败要说清「怎么办」，不能只丢一个 EADDRINUSE：
  // 面板最常见的启动失败就是「已经开着一个」，人看到英文错误码只会以为坏了。
  const port = Number(process.env.MY_AGENT_PANEL_PORT || 8788);
  if (error.code === 'EADDRINUSE') {
    console.error(`[server] 端口 ${port} 已被占用：很可能本面板已经在运行了。`);
    console.error(`  · 直接打开 http://127.0.0.1:${port} 就能用（不用再启动第二个）`);
    console.error(`  · 想开第二个就换端口：MY_AGENT_PANEL_PORT=8790 node server.mjs`);
  } else if (error.code === 'EACCES') {
    console.error(`[server] 没有权限监听端口 ${port}（1024 以下的端口需要管理员）。`);
    console.error('  · 换一个高位端口：MY_AGENT_PANEL_PORT=8788 node server.mjs');
  } else {
    console.error(`[server] 监听失败：${error.message}`);
    console.error('  · 先确认端口没被别的程序占用；换端口用 MY_AGENT_PANEL_PORT=<数字>');
  }
  console.error(`  · 原始错误：${error.code ?? ''} ${error.message}`.trim());
  process.exit(1);
});

// 浏览器要等真的监听成功再开：先开的话第一屏是浏览器的「拒绝连接」，
// 过几百毫秒它自己重试才看到面板——这就是每次启动先闪一下的那一下（2026-12-13 修）。
// MY_AGENT_NO_BROWSER=1 可以不开（跑烟测时用）。
function openBrowser(url) {
  if (process.env.MY_AGENT_NO_BROWSER === '1') return;
  try {
    const child = spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true });
    child.on('error', () => { /* 没浏览器也不影响面板 */ });
    child.unref();
  } catch { /* 同上 */ }
}

server.listen(PORT, HOST, () => {
  console.log(`my-agent panel: http://${HOST}:${PORT}`);
  if (!BOUND_LOCAL) console.log('[security] 局域网模式：非本机访问需要 MY_AGENT_TOKEN');
  const shown = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
  console.log(`[browser] 端口已就绪，打开 http://${shown}:${PORT}`);
  openBrowser(`http://${shown}:${PORT}`);
  // 启动时与每 10 分钟从 provider 拉一次档位，缓存到 data/models-live.json。
  refreshModelCapabilities().catch(() => {});
  const timer = setInterval(() => refreshModelCapabilities().catch(() => {}), 10 * 60 * 1000);
  timer.unref?.();
  startRemote();
  startTunnel();
});
