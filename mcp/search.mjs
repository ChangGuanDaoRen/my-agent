// 委员的检索服务（stdio MCP，换行分帧 JSON-RPC）。
// 只做两件事：search（找网页）与 fetch（把一页正文读成纯文本）。
// 都是只读的 GET，不点按钮、不填表、不碰登录态——那类操作属于车间，不属于委员。
//
// 解析逻辑（Bing / DuckDuckGo 的取结果、去标签、解实体）借鉴自 pi 的 web-search 脚本，
// 已按本工程重写：零依赖、纯 Node、失败就报失败，不编造结果。
import readline from 'node:readline';
import net from 'node:net';
import dns from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const PROXY = process.env.SEARCH_PROXY || 'http://127.0.0.1:17890';
const TIMEOUT_MS = Number(process.env.SEARCH_TIMEOUT_MS || 12000);
const MAX_BYTES = 32 * 1024 * 1024;

function note(text) {
  process.stderr.write(`${text}\n`);
}

/** 私有、本机、链路本地地址：委员不该借检索工具去摸内网服务或面板自己。 */
export function isPrivateAddress(address) {
  const family = net.isIP(String(address ?? ''));
  if (family === 4) {
    const [a, b] = String(address).split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || a >= 224;
  }
  if (family === 6) {
    const lower = String(address).toLowerCase();
    return lower === '::1' || lower === '::' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('::ffff:127.');
  }
  return false;
}

/**
 * 只放行公网 http/https。解析到内网就拒——否则一句「抓取 http://127.0.0.1:8790/api/state」
 * 就能把面板的管理接口读出来。重定向每一跳都重新校验（见 get）。
 */
export async function assertPublicUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw ?? ''));
  } catch {
    throw new Error(`URL 不合法：${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`只允许 http 或 https：${parsed.protocol}`);
  if (parsed.username !== '' || parsed.password !== '') throw new Error('URL 里不要带用户名或密码');
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new Error(`拒绝访问内网或本机地址：${host}`);
    return parsed;
  }
  let records = [];
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`域名解析失败：${host}`);
  }
  const bad = records.find((record) => isPrivateAddress(record.address));
  if (bad) throw new Error(`拒绝访问内网或本机地址：${host} → ${bad.address}`);
  return parsed;
}

const MAX_REDIRECTS = 5;

async function get(url, { viaProxy = false } = {}) {
  if (!viaProxy) {
    try {
      let current = String(url);
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        await assertPublicUrl(current);
        const response = await fetch(current, {
          headers: {
            'user-agent': UA,
            accept: 'text/html,application/xhtml+xml',
            'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
          signal: AbortSignal.timeout(TIMEOUT_MS),
          // 自己跟跳转：每一跳都要重新过公网校验，不能让 fetch 把内网地址带进来
          redirect: 'manual',
        });
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) throw new Error(`跳转没有 Location：HTTP ${response.status}`);
          current = new URL(location, current).toString();
          continue;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const declared = Number(response.headers.get('content-length') ?? 0);
        if (declared > MAX_BYTES) throw new Error(`响应太大：${declared} 字节`);
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > MAX_BYTES) throw new Error(`响应太大：${buffer.byteLength} 字节`);
        return new TextDecoder().decode(buffer);
      }
      throw new Error('跳转次数太多');
    } catch (error) {
      note(`[warn] 直连失败：${error.message}，改用代理`);
    }
  }
  await assertPublicUrl(url);
  const args = ['-4', '-sS', '-L', '-m', String(Math.ceil(TIMEOUT_MS / 1000)), '-A', UA, '-x', PROXY, url];
  const { stdout } = await execFileP('curl', args, { maxBuffer: MAX_BYTES });
  return stdout;
}

function decodeEntities(text) {
  return String(text)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&ensp;|&emsp;|&thinsp;/g, ' ')
    .replace(/&middot;/g, '·')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&hellip;/g, '…')
    .replace(/&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function stripTags(text) {
  return decodeEntities(String(text).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function unwrapDdg(href) {
  let url = decodeEntities(href);
  if (url.startsWith('//')) url = `https:${url}`;
  try {
    const parsed = new URL(url);
    if (/(^|\.)duckduckgo\.com$/.test(parsed.hostname) && parsed.pathname.includes('/l/')) {
      const target = parsed.searchParams.get('uddg');
      if (target) return decodeURIComponent(target);
    }
  } catch {}
  return url;
}

function unwrapBing(href) {
  let url = decodeEntities(href);
  if (url.startsWith('//')) url = `https:${url}`;
  try {
    const parsed = new URL(url);
    if (/(^|\.)bing\.com$/.test(parsed.hostname) && parsed.pathname.startsWith('/ck/')) {
      const raw = parsed.searchParams.get('u');
      if (raw && raw.startsWith('a1')) {
        const base64 = raw.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const decoded = Buffer.from(padded, 'base64').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
  } catch {}
  return url;
}

function parseBing(html, count) {
  const chunks = String(html).split(/<li[^>]*class="[^"]*\bb_algo\b[^"]*"/i).slice(1);
  const out = [];
  for (const chunk of chunks) {
    if (out.length >= count) break;
    const heading = chunk.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    if (!heading) continue;
    const anchor = heading[1].match(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!anchor) continue;
    const url = unwrapBing(anchor[1]);
    if (!/^https?:\/\//i.test(url)) continue;
    const para = chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    out.push({ title: stripTags(anchor[2]) || '(无标题)', url, snippet: para ? stripTags(para[1]) : '' });
  }
  return out;
}

function anchorsByClass(html, className) {
  const pattern = new RegExp(`<a\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, 'gi');
  const out = [];
  let match;
  while ((match = pattern.exec(html))) {
    const tag = match[0];
    const href = tag.match(/href="([^"]*)"/i);
    const start = pattern.lastIndex;
    const end = html.indexOf('</a>', start);
    if (end < 0) continue;
    out.push({ href: href ? href[1] : '', text: stripTags(html.slice(start, end)) });
    pattern.lastIndex = end + 4;
  }
  return out;
}

function parseDdg(html, count) {
  const titles = anchorsByClass(html, 'result__a');
  const snippets = anchorsByClass(html, 'result__snippet');
  const out = [];
  for (let index = 0; index < titles.length && out.length < count; index += 1) {
    const url = unwrapDdg(titles[index].href);
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ title: titles[index].text || '(无标题)', url, snippet: snippets[index] ? snippets[index].text : '' });
  }
  return out;
}

function parseDdgLite(html, count) {
  const links = anchorsByClass(html, 'result-link');
  const snippets = anchorsByClass(html, 'result-snippet');
  const out = [];
  for (let index = 0; index < links.length && out.length < count; index += 1) {
    const url = unwrapDdg(links[index].href);
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ title: links[index].text || '(无标题)', url, snippet: snippets[index] ? snippets[index].text : '' });
  }
  return out;
}

const PROVIDERS = [
  { id: 'bing', url: (query) => `https://cn.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN&ensearch=0`, parse: parseBing },
  { id: 'ddg', url: (query) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, parse: parseDdg },
  { id: 'ddg-lite', url: (query) => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, parse: parseDdgLite },
];

async function search(query, count, only) {
  const list = only ? PROVIDERS.filter((provider) => provider.id === only) : PROVIDERS;
  if (list.length === 0) throw new Error(`未知的 provider：${only}`);
  const errors = [];
  for (const provider of list) {
    try {
      const html = await get(provider.url(query));
      const results = provider.parse(html, count);
      if (results.length > 0) return { provider: provider.id, results };
      errors.push(`${provider.id}：解析不到结果`);
    } catch (error) {
      errors.push(`${provider.id}：${error.message.split('\n')[0]}`);
    }
  }
  throw new Error(errors.join('；'));
}

async function fetchText(url, maxChars) {
  const html = await get(url);
  const cleaned = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeEntities(cleaned)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
  const truncated = text.length > maxChars;
  return { url, text: truncated ? text.slice(0, maxChars) : text, chars: text.length, truncated };
}

const TOOLS = [
  {
    name: 'search',
    description: '搜网页，返回标题、URL 与摘要。只读；没有结果就报失败，不编造。',
    inputSchema: {
      type: 'object',
      required: ['query'],
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '搜索词' },
        count: { type: 'number', minimum: 1, maximum: 20, description: '条数，默认 8' },
        provider: { type: 'string', enum: ['bing', 'ddg', 'ddg-lite'], description: '强制指定搜索源' },
      },
    },
  },
  {
    name: 'fetch',
    description: '把一个 URL 的正文读成纯文本（去标签、压空白）。只读；不执行页面脚本，不处理登录态。',
    inputSchema: {
      type: 'object',
      required: ['url'],
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: '要读的网址，http/https' },
        maxChars: { type: 'number', minimum: 200, maximum: 40000, description: '截断长度，默认 8000' },
      },
    },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function callTool(name, args = {}) {
  if (name === 'search') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query === '') throw new Error('SEARCH_NO_QUERY');
    const count = Number.isFinite(args.count) ? Math.min(20, Math.max(1, args.count)) : 8;
    const { provider, results } = await search(query, count, args.provider);
    return { query, provider, results };
  }
  if (name === 'fetch') {
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!/^https?:\/\//i.test(url)) throw new Error('FETCH_BAD_URL');
    const maxChars = Number.isFinite(args.maxChars) ? Math.min(40000, Math.max(200, args.maxChars)) : 8000;
    return await fetchText(url, maxChars);
  }
  throw new Error(`UNKNOWN_TOOL:${name}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (method === undefined) return;

  try {
    if (method === 'initialize') {
      reply(id, {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'search', version: '0.1.0' },
      });
      return;
    }
    if (method === 'ping') {
      reply(id, {});
      return;
    }
    if (method === 'tools/list') {
      reply(id, { tools: TOOLS });
      return;
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments ?? {};
      try {
        const value = await callTool(name, args);
        reply(id, { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
      } catch (error) {
        // 工具级失败放进结果里，让模型看到原因；协议级错误才走 JSON-RPC error
        reply(id, { content: [{ type: 'text', text: `失败：${error.message}` }], isError: true });
      }
      return;
    }
    fail(id, -32601, `unknown method ${method}`);
  } catch (error) {
    fail(id, -32603, String(error?.message ?? error));
  }
});
