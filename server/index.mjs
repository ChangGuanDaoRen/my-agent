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
// 默认监听所有网卡：手机在同一 WiFi 下可以直接访问 http://<电脑局域网 IP>:8790，
// 不必绕 remote + cloudflared（那个是给「出门以后」用的）。
// 只想本机访问就设 MY_AGENT_HOST=127.0.0.1。
const HOST = process.env.MY_AGENT_HOST || '0.0.0.0';
const PORT = Number(process.env.MY_AGENT_PANEL_PORT ?? 8790);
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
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
  console.error(`[server] 监听失败：${error.message}`);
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
