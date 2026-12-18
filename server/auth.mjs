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
