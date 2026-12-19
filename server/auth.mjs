// 面板的访问控制：默认只监听本机，非本机来源要令牌。
// 抽成模块是为了能单测（index.mjs 一加载就 listen，测试里不能 import 它）。
import crypto from 'node:crypto';

/** 本机来源不需要令牌：内置远程入口也是从 127.0.0.1 连进来的，保持一键启动不变。 */
export function remoteIsLoopback(address) {
  const value = String(address ?? '');
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
}

/**
 * 取令牌：Authorization: Bearer、X-My-Agent-Token、cookie。
 * 不再支持 ?token=：凭据进 URL 会留在浏览器历史、Referer 与代理日志里。
 * EventSource 在登录页种过 cookie 后会把 cookie 一起带上，不需要 URL 令牌。
 */
export function tokenFrom(req) {
  const auth = String(req.headers.authorization ?? '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const header = req.headers['x-my-agent-token'];
  if (typeof header === 'string' && header.trim() !== '') return header.trim();
  const cookie = String(req.headers.cookie ?? '');
  const match = /(?:^|;\s*)my-agent-token=([^;]+)/.exec(cookie);
  if (match) return decodeURIComponent(match[1]);
  return '';
}

/** 定长比较，别让响应时间泄露「前缀对了多少」。 */
export function tokenMatches(got, expected) {
  const want = String(expected ?? '');
  if (want === '') return true;
  const a = Buffer.from(String(got ?? ''), 'utf8');
  const b = Buffer.from(want, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 浏览器跨站发起的写请求带 Origin；与 Host 不一致就拒。curl / 内核没有 Origin，放行。 */
export function sameOrigin(headers) {
  const origin = headers?.origin;
  if (typeof origin !== 'string' || origin === '') return true;
  if (origin === 'null') return false;
  try {
    return new URL(origin).host === String(headers?.host ?? '');
  } catch {
    return false;
  }
}

/**
 * DNS rebinding 防护：校验 Host 头只能是我们认可的主机。
 * 恶意网页把域名重绑定到 127.0.0.1 后，浏览器发出的 Host 是攻击者域名；
 * 若只靠 sameOrigin（无 Origin 的 GET/导航请求放行）就会被打到本机面板。
 *
 * @param {string} hostHeader 请求的 Host 头（可能带端口）
 * @param {{boundHost:string, port:number, allowAny?:boolean}} options
 *   boundHost: 面板实际监听地址；port: 面板端口；
 *   allowAny: 局域网模式（HOST=0.0.0.0/::），此时放行任意 Host（由 TOKEN 承担访问控制）。
 */
export function validHostHeader(hostHeader, { boundHost, port, allowAny = false } = {}) {
  if (allowAny) return true;
  const host = String(hostHeader ?? '').trim().toLowerCase();
  if (host === '') return false;
  // 去掉端口（含 IPv6 方括号形式）。
  let hostname = host;
  const bracketEnd = host.indexOf(']');
  if (host.startsWith('[') && bracketEnd >= 0) {
    hostname = host.slice(1, bracketEnd);
  } else {
    const colon = host.lastIndexOf(':');
    // 只在端口部分是数字时去掉，避免误伤裸 IPv6（本实现里裸 IPv6 都带方括号）。
    if (colon >= 0 && /^\d+$/.test(host.slice(colon + 1))) hostname = host.slice(0, colon);
  }
  const expectedPort = Number(port);
  // 本机回环：回环地址不受端口约束（远程入口反代、curl、直接访问都用回环）。
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
      || hostname === '::ffff:127.0.0.1') return true;
  // 显式绑定的非回环地址：必须匹配配置的主机名与端口。
  const expectedHost = String(boundHost ?? '').trim().toLowerCase();
  if (expectedHost && hostname === expectedHost && Number.isFinite(expectedPort)) return true;
  return false;
}
