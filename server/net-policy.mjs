// 出站 URL 安全策略：只连全球可公网路由的地址，防 SSRF / DNS rebinding。
// 算法参照独立项目 agent-search/src/network/policy.mjs（IANA 特殊地址表、IPv4-mapped / NAT64 处理），
// 在本仓库内自包含实现——跨仓库 import 会破坏"各自独立 MCP/工具"的边界。
// 只用于 provider 发现/测试这类"用户可填任意地址"的路由；真正的模型推理调用不经过这里。
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';

const IPV4_BLOCKED = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
];
const IPV6_BLOCKED = [
  '::/96', '64:ff9b:1::/48', '100::/64', '2001::/23', '2001:db8::/32', '2002::/16',
  '3fff::/20', '5f00::/16', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
];

/** 安全策略拒绝（非公网地址/URL 校验失败等）。与网络失败（超时/拒连/DNS 失败）分开，便于调用方如实措辞。 */
export class NetPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'NetPolicyError';
    this.code = code;
    this.policy = true;
  }
}

export function isPolicyError(error) {
  return error instanceof NetPolicyError || error?.policy === true;
}

function policyError(code, message) {
  return new NetPolicyError(code, message);
}

function parseIPv4Bytes(address) {
  if (typeof address !== 'string') return null;
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    if (!/^(0|[1-9]\d{0,2})$/.test(parts[i])) return null;
    const value = Number(parts[i]);
    if (value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

function parseIPv6Bytes(raw) {
  let address = String(raw ?? '').trim().toLowerCase();
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1);
  if (address === '' || address.includes('%') || !address.includes(':')) return null;
  const lastColon = address.lastIndexOf(':');
  const tail = address.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4Bytes(tail);
    if (!v4) return null;
    address = `${address.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : halves[0].split(':');
  const right = halves.length === 2 ? (halves[1] === '' ? [] : halves[1].split(':')) : [];
  if (left.length + right.length > 8) return null;
  if (halves.length === 1 && left.length !== 8) return null;
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    const value = Number.parseInt(groups[i], 16);
    bytes[i * 2] = (value >> 8) & 0xff;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function bytesToBigInt(bytes) {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}
const cidrCache = new Map();
function inCidr(value, cidr, family) {
  const key = `${family}:${cidr}`;
  let entry = cidrCache.get(key);
  if (!entry) {
    const [base, bitsText] = cidr.split('/');
    const bits = Number(bitsText);
    const totalBits = family === 4 ? 32 : 128;
    const bytes = family === 4 ? parseIPv4Bytes(base) : parseIPv6Bytes(base);
    if (!bytes || !Number.isInteger(bits) || bits < 0 || bits > totalBits) throw new Error(`非法 CIDR ${cidr}`);
    entry = { base: bytesToBigInt(bytes), bits, totalBits };
    cidrCache.set(key, entry);
  }
  return (value >> BigInt(entry.totalBits - entry.bits)) === (entry.base >> BigInt(entry.totalBits - entry.bits));
}
function first16Prefix(bytes, prefixBytes) {
  for (let i = 0; i < prefixBytes.length; i += 1) if (bytes[i] !== prefixBytes[i]) return false;
  return true;
}

/** IANA 特殊地址判定：只返回 public=true 的全球可路由地址。 */
export function classifyAddress(address) {
  const text = String(address ?? '').trim();
  const family = net.isIP(text);
  if (family === 4) {
    const bytes = parseIPv4Bytes(text);
    if (!bytes) return { public: false, family: 4, reason: 'invalid_ipv4' };
    const value = bytesToBigInt(bytes);
    for (const cidr of IPV4_BLOCKED) if (inCidr(value, cidr, 4)) return { public: false, family: 4, reason: `IPv4 ${cidr}` };
    return { public: true, family: 4, reason: 'global' };
  }
  if (family === 6) {
    const bytes = parseIPv6Bytes(text);
    if (!bytes) return { public: false, family: 6, reason: 'invalid_ipv6' };
    // IPv4-mapped ::ffff:0:0/96 整段拒绝，连 ::ffff:8.8.8.8 也不放行。
    const mappedPrefix = new Uint8Array(12);
    mappedPrefix[10] = 0xff;
    mappedPrefix[11] = 0xff;
    if (first16Prefix(bytes, mappedPrefix)) return { public: false, family: 6, reason: 'IPv4-mapped ::ffff:0:0/96' };
    // NAT64 well-known 64:ff9b::/96：按内嵌 IPv4 判定，防止绕回内网。
    const nat64 = parseIPv6Bytes('64:ff9b::');
    if (first16Prefix(bytes, nat64.slice(0, 12))) {
      const v4 = new Uint8Array([bytes[12], bytes[13], bytes[14], bytes[15]]);
      const value = bytesToBigInt(v4);
      const blocked = IPV4_BLOCKED.find((cidr) => inCidr(value, cidr, 4));
      return blocked
        ? { public: false, family: 6, reason: `nat64 ${blocked}` }
        : { public: true, family: 6, reason: 'nat64-global' };
    }
    const value = bytesToBigInt(bytes);
    for (const cidr of IPV6_BLOCKED) if (inCidr(value, cidr, 6)) return { public: false, family: 6, reason: `IPv6 ${cidr}` };
    if (!inCidr(value, '2000::/3', 6)) return { public: false, family: 6, reason: 'IPv6 非全球单播' };
    return { public: true, family: 6, reason: 'global' };
  }
  return { public: false, family: 0, reason: 'not_an_ip' };
}

/** 回环地址判定：只认 IPv4 127.0.0.0/8 与 IPv6 ::1（不含 IPv4-mapped 形式）。 */
export function isLoopbackAddress(address) {
  const text = String(address ?? '').trim().replace(/^\[|\]$/g, '');
  const family = net.isIP(text);
  if (family === 4) {
    const bytes = parseIPv4Bytes(text);
    return Boolean(bytes) && bytes[0] === 127;
  }
  if (family === 6) {
    const bytes = parseIPv6Bytes(text);
    if (!bytes) return false;
    for (let i = 0; i < 15; i += 1) if (bytes[i] !== 0) return false;
    return bytes[15] === 1;
  }
  return false;
}

/**
 * models.json 里已保存 provider 的 baseURL 主机是不是回环：
 *   · IPv4 127.0.0.0/8 或 IPv6 ::1 字面量；
 *   · 主机名 localhost（DNS 解析结果必须全部是回环，任一不是/解析失败都算 false）。
 * 仅用于「测试已保存的本地 provider」这条用户显式意图的路由放开回环；其它私网地址一律不算。
 */
export async function isLoopbackBaseUrl(rawUrl, { lookup = (h, o) => dns.lookup(h, o), timeoutMs = 2000 } = {}) {
  let url;
  try { url = validateHttpUrl(rawUrl); } catch { return false; }
  const hostname = bareHostname(url).toLowerCase();
  if (hostname === '') return false;
  if (net.isIP(hostname) !== 0) return isLoopbackAddress(hostname);
  if (hostname !== 'localhost') return false;
  let timer = null;
  try {
    const records = await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('lookup timeout')), timeoutMs); }),
    ]);
    const list = (Array.isArray(records) ? records : [records])
      .map((item) => String(item?.address ?? '').trim())
      .filter((address) => address !== '');
    return list.length > 0 && list.every((address) => isLoopbackAddress(address));
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function bareHostname(url) {
  const host = String(url?.hostname ?? '');
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** URL 语法校验：http/https、无凭据、无控制字符、长度受限。校验失败属于安全策略拒绝。 */
export function validateHttpUrl(raw, { maxUrlLength = 4096 } = {}) {
  if (typeof raw !== 'string' || raw.trim() === '') throw policyError('URL_INVALID', 'URL 不能为空');
  const input = raw.trim();
  if (input.length > maxUrlLength) throw policyError('URL_TOO_LONG', `URL 超过长度上限 ${maxUrlLength}`);
  if (/[\u0000-\u001f\u007f]/.test(input)) throw policyError('URL_INVALID', 'URL 含控制字符');
  let parsed;
  try { parsed = new URL(input); } catch { throw policyError('URL_INVALID', 'URL 不合法'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw policyError('UNSUPPORTED_PROTOCOL', `只允许 http 或 https：${parsed.protocol}`);
  if (parsed.username !== '' || parsed.password !== '') throw policyError('URL_CREDENTIALS_REJECTED', 'URL 里不要带用户名或密码');
  if (!parsed.hostname) throw policyError('URL_INVALID', 'URL 缺少主机名');
  if (parsed.hostname.includes('%')) throw policyError('URL_INVALID', '主机名含非法百分号转义');
  return parsed;
}

/**
 * 解析目标并验证所有 DNS 记录都在公网；IP 字面量直接判定。返回可固定的连接地址。
 * allowLoopback=true 时额外允许回环（127.0.0.0/8、::1）：只给「本地 provider 发现/测试」两条显式路由用，
 * 其它非公网地址（10/8、172.16/12、192.168/16、169.254/16、100.64/10、0.0.0.0/8、ULA 等）任何情况仍拒。
 */
export async function resolvePublicTarget(rawUrl, { lookup = (h, o) => dns.lookup(h, o), signal = undefined, timeoutMs = 6000, allowLoopback = false } = {}) {
  const url = rawUrl instanceof URL ? rawUrl : validateHttpUrl(rawUrl);
  const hostname = bareHostname(url);
  const literalFamily = net.isIP(hostname);
  if (literalFamily !== 0) {
    const verdict = classifyAddress(hostname);
    if (verdict.public || (allowLoopback && isLoopbackAddress(hostname))) {
      return { url, hostname, address: hostname, family: literalFamily };
    }
    throw policyError('BLOCKED_ADDRESS', `拒绝访问非公网地址：${hostname}（${verdict.reason}）`);
  }
  let records;
  let timer = null;
  try {
    records = await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`域名解析超时：${hostname}`)), timeoutMs); }),
    ]);
  } catch (error) {
    if (signal?.aborted) throw new Error('请求已取消');
    throw new Error(`域名解析失败：${hostname}（${error?.message ?? error}）`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const list = (Array.isArray(records) ? records : [records])
    .filter((item) => item && typeof item.address === 'string' && item.address.trim() !== '')
    .map((item) => ({ address: item.address.trim(), family: Number(item.family) || net.isIP(item.address) }));
  if (list.length === 0) throw new Error(`域名解析结果为空：${hostname}`);
  for (const record of list) {
    if (net.isIP(record.address) === 0) throw new Error(`域名解析结果不是合法 IP：${hostname}`);
    const verdict = classifyAddress(record.address);
    if (verdict.public || (allowLoopback && isLoopbackAddress(record.address))) continue;
    throw policyError('BLOCKED_ADDRESS', `拒绝访问：${hostname} 解析到非公网地址 ${record.address}（${verdict.reason}）`);
  }
  const chosen = list.find((item) => item.family === 4) ?? list[0];
  return { url, hostname, address: chosen.address, family: chosen.family };
}

/** 默认请求跳：用固定 IP 连接（lookup 不再重新解析），TLS 校验证书，逐跳都由 resolvePublicTarget 决定。 */
function defaultRequestHop(target, { method = 'GET', headers = {}, timeoutMs = 8000, maxBytes = 2 * 1024 * 1024, signal }) {
  return new Promise((resolve, reject) => {
    const url = target.url;
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;
    const req = mod.request({
      protocol: url.protocol,
      hostname: target.hostname,
      port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
      method,
      path: `${url.pathname}${url.search}`,
      headers: { ...headers, host: url.host, 'accept-encoding': 'identity' },
      agent: false,
      rejectUnauthorized: true,
      servername: isHttps && net.isIP(target.hostname) === 0 ? target.hostname : undefined,
      lookup: (_host, options, callback) => {
        if (options?.all) callback(null, [{ address: target.address, family: target.family }]);
        else callback(null, target.address, target.family);
      },
      signal,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { res.destroy(new Error('响应超过字节上限')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.end();
  });
}

/**
 * 安全的文本请求：每跳都解析并校验公网目标，重定向逐跳重新校验，固定 IP 连接防 DNS rebinding。
 * allowLoopback=true 时每跳额外允许回环（仅两条本地 provider 路由显式传入）；重定向到其他非公网地址仍会拒绝。
 * resolveTarget / requestHop 可注入用于离线测试；生产默认走上面的实现。
 */
export async function safeFetchText(rawUrl, {
  method = 'GET', headers = {}, timeoutMs = 8000, maxBytes = 2 * 1024 * 1024, maxRedirects = 5, signal, allowLoopback = false,
  resolveTarget = (url, opts) => resolvePublicTarget(url, opts),
  requestHop = defaultRequestHop,
} = {}) {
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const target = await resolveTarget(current, { signal, timeoutMs, allowLoopback });
    const response = await requestHop(target, { method, headers, timeoutMs, maxBytes, signal });
    const location = response.headers?.location;
    if (response.status >= 300 && response.status < 400 && location) {
      current = new URL(Array.isArray(location) ? location[0] : location, target.url).toString();
      continue;
    }
    return { ok: response.status >= 200 && response.status < 300, status: response.status, text: response.text, url: target.url.href };
  }
  throw policyError('REDIRECT_LIMIT', `重定向次数超过上限 ${maxRedirects}`);
}
