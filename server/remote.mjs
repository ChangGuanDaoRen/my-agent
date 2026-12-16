// 内置远程入口：登录门 + 反向代理到本机面板。
// 随 my-agent 面板在同一个进程里起停，只监听 127.0.0.1:8789；面板仍只监听 127.0.0.1:8790。
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRemoteAuth } from './remote-auth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');
const COOKIE_NAME = 'my_agent_remote';
const MAX_BODY = 1024 * 1024;
const COMPRESSIBLE = /\.(css|js|mjs|html|json|svg|txt|md)$/i;

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function cookieValue(req) {
  const raw = req.headers.cookie;
  if (typeof raw !== 'string') return '';
  for (const part of raw.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() !== COOKIE_NAME) continue;
    try {
      return decodeURIComponent(part.slice(at + 1).trim());
    } catch {
      return '';
    }
  }
  return '';
}

function clientIp(req) {
  const fwd = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress ?? '-';
}

function readBody(req, res, cb) {
  let size = 0;
  const chunks = [];
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY) {
      res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('too large');
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    let body = null;
    try {
      const text = Buffer.concat(chunks).toString('utf8');
      body = text ? JSON.parse(text) : {};
    } catch {
      body = null;
    }
    cb(body);
  });
}

// Cloudflare 隧道下访客走 http 时浏览器会丢 Secure cookie。
function forceHttps(req, res) {
  const value = req.headers['cf-visitor'];
  if (!value) return false;
  let scheme = '';
  try {
    scheme = JSON.parse(value).scheme || '';
  } catch {
    return false;
  }
  if (scheme !== 'http') return false;
  const host = req.headers.host || '';
  if (!host) return false;
  res.writeHead(301, { Location: `https://${host}${req.url}` });
  res.end();
  return true;
}

export function createRemoteGate({
  targetHost = '127.0.0.1',
  targetPort = 8790,
  host = '127.0.0.1',
  port = 8789,
  root = DEFAULT_ROOT,
  auth = null,
  authFile = null,
  now = null,
  logger = console,
} = {}) {
  const gateAuth = auth ?? createRemoteAuth({ file: authFile ?? undefined, now: now ?? undefined });
  const loginHtml = fs.readFileSync(path.join(root, 'public', 'remote-login.html'));
  const upstreamAgent = new http.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15000 });

  function logError(message) {
    try {
      (logger.error ?? console.error)(`[remote] ${message}`);
    } catch {
      /* ignore */
    }
  }

  // 面板写请求校验 Origin 与 Host 同源；反代把 Host 改写成上游地址后，
  // 与进来的 Host 同源的 Origin/Referer 也要一起改写，跨站的原样传给面板拒绝。
  function withUpstreamOrigin(headers) {
    const upstream = `http://${targetHost}:${targetPort}`;
    const publicHost = String(headers.host ?? '');
    const out = { ...headers };
    for (const key of ['origin', 'referer']) {
      const raw = out[key];
      if (typeof raw !== 'string' || raw === '' || raw === 'null') continue;
      try {
        const url = new URL(raw);
        if (url.host !== publicHost) continue;
        out[key] = key === 'origin' ? upstream : `${upstream}${url.pathname}${url.search}`;
      } catch {
        /* 解析不了就原样传 */
      }
    }
    return out;
  }

  function proxy(req, res) {
    const headers = withUpstreamOrigin(req.headers);
    headers.host = `${targetHost}:${targetPort}`;
    delete headers['cf-connecting-ip'];
    const isEventStream = String(req.headers.accept || '').includes('text/event-stream');
    const up = http.request(
      {
        host: targetHost,
        port: targetPort,
        method: req.method,
        path: req.url,
        headers,
        agent: upstreamAgent,
      },
      (upRes) => {
        const status = upRes.statusCode ?? 502;
        const alreadyEncoded = Boolean(upRes.headers['content-encoding']);
        const acceptsGzip = String(req.headers['accept-encoding'] || '').includes('gzip');
        const canGzip =
          req.method === 'GET' &&
          status === 200 &&
          !alreadyEncoded &&
          acceptsGzip &&
          COMPRESSIBLE.test(new URL(req.url || '/', 'http://x').pathname);

        if (canGzip) {
          const out = { ...upRes.headers };
          delete out['content-length'];
          out['content-encoding'] = 'gzip';
          out.vary = 'accept-encoding';
          res.writeHead(status, out);
          upRes.pipe(zlib.createGzip({ level: 6 })).pipe(res);
        } else {
          res.writeHead(status, upRes.headers);
          upRes.pipe(res);
        }
        upRes.on('error', () => {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        });
      },
    );

    if (isEventStream) up.setTimeout(0);
    else up.setTimeout(30000, () => up.destroy(new Error('UPSTREAM_TIMEOUT')));

    up.on('error', (error) => {
      logError(`代理失败：${error.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`my-agent 面板没起来（${targetHost}:${targetPort}）：${error.message}`);
      }
    });
    req.pipe(up);
  }

  function handleRequest(req, res) {
    if (forceHttps(req, res)) return;
    const ip = clientIp(req);
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'GET' && pathname === '/healthz') {
      return sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        target: `${targetHost}:${targetPort}`,
        uptimeMs: Math.round(process.uptime() * 1000),
      });
    }

    if (method === 'GET' && pathname === '/login') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': loginHtml.length,
        'Cache-Control': 'no-store',
      });
      return res.end(loginHtml);
    }

    if (method === 'POST' && pathname === '/login') {
      const lock = gateAuth.isLocked(ip);
      if (lock.locked) {
        return sendJson(res, 429, { error: '尝试过多，稍后再试', retryAfterMs: lock.retryAfterMs }, {
          'Retry-After': String(Math.ceil(lock.retryAfterMs / 1000)),
        });
      }
      return readBody(req, res, (body) => {
        const secret = typeof body?.secret === 'string' ? body.secret.trim() : '';
        const code = typeof body?.code === 'string' ? body.code.trim() : '';
        if (!secret || !code) return sendJson(res, 401, { error: '密钥或验证码不对' });
        if (!gateAuth.verifySecret(secret)) {
          gateAuth.recordFailure(ip);
          return sendJson(res, 401, { error: '密钥或验证码不对' });
        }
        if (!gateAuth.verifyTotp(code, ip)) return sendJson(res, 401, { error: '密钥或验证码不对' });
        const value = gateAuth.makeCookie();
        res.setHeader(
          'Set-Cookie',
          `${COOKIE_NAME}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.floor(gateAuth.constants.COOKIE_TTL_MS / 1000)}`,
        );
        return sendJson(res, 200, { ok: true });
      });
    }

    if (!gateAuth.checkCookie(cookieValue(req)).ok) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      return res.end();
    }
    return proxy(req, res);
  }

  const server = http.createServer((req, res) => {
    try {
      handleRequest(req, res);
    } catch (error) {
      logError(`处理请求失败：${error.message}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('remote gate error');
      } else {
        res.destroy();
      }
    }
  });

  server.on('clientError', (error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  return {
    server,
    auth: gateAuth,
    host,
    port,
    listen() {
      return server.listen(port, host);
    },
    close() {
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          upstreamAgent.destroy();
          resolve();
        };
        try {
          server.close(finish);
          server.closeAllConnections?.();
        } catch {
          finish();
        }
      });
    },
  };
}

export default createRemoteGate;
