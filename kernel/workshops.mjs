// 一个委员可以管多个工作区：每个工作区一份 my-workshop 工具（一个进程只认一个 --workshop）。
// 这里只算「哪个工作区用哪个 MCP 名字」，不碰进程：名字稳定、可读、和目录一一对应，
// 提示词和工具名才能对得上。写成纯函数是为了能单独测，也方便别处复用。
//
// 稳定性是这个模块唯一的硬要求：名字只由「目录」决定，不由「它在列表里排第几」决定。
// 为什么：工作区顺序变了、删掉一个、新加一个、切会话，工具前缀一旦跟着变，
// 上一轮的回执、面板链接、提示词里写的前缀就全部指向别的工作区——那是最难发现的串数据。
import path from 'node:path';

/** 委员负责的工作区列表：优先 workspaces，老记录退回单个 workshop。 */
export function workshopTargets(member = {}) {
  const list = Array.isArray(member.workspaces) ? member.workspaces : [];
  const cleaned = [...new Set(list.map((item) => String(item ?? '').trim()).filter(Boolean))];
  if (cleaned.length > 0) return cleaned;
  const fallback = typeof member.workshop === 'string' ? member.workshop.trim() : '';
  return fallback ? [fallback] : [];
}

/** 目录名 → 能放进 MCP 服务名的片段：小写、非字母数字换连字符。 */
export function slugForServer(dir) {
  const base = path.basename(String(dir ?? '')).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return base || 'ws';
}

/** 工作区目录的稳定比较键：解析成绝对路径、统一斜杠；Windows 目录大小写不敏感。 */
export function workspaceKey(dir) {
  const raw = String(dir ?? '').trim();
  if (!raw) return '';
  let resolved = raw;
  try { resolved = path.resolve(raw); } catch { /* 保留原文 */ }
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** 在一组已配置工作区里按目录精确匹配（不做前缀/子目录放宽，也不是路径沙箱）。 */
export function findWorkspace(list, input) {
  const key = workspaceKey(input);
  if (!key) return '';
  const items = Array.isArray(list) ? list : [];
  return items.find((item) => workspaceKey(item) === key) ?? '';
}

/** 目录的归一化写法：Windows 上大小写与斜杠方向不同，不该被当成两个目录。 */
function normalizeDir(dir) {
  return String(dir ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * 给一组工作区分配 MCP 服务名。
 *
 * 规则（全部只依赖目录本身）：
 *   - 只有一个工作区：用 baseName（my-workshop）——老会话与老提示词的最大兼容；
 *   - 多个工作区：每个工作区都用 `<baseName>-<目录名>`，撞名（不同根下同名目录）按
 *     「归一化路径排序」加序号。排序只用来给撞名分组定先后，不改变任何目录自己的名字，
 *     所以增删别的工作区、调整顺序，都不会让某个目录的名字被别人顺走。
 *   - taken 是已被占用的服务名（mcp.json 里别的服务），一律避开。
 */
export function workshopServers(baseName, workspaces = [], taken = []) {
  const unique = [...new Set((Array.isArray(workspaces) ? workspaces : []).map((item) => String(item ?? '').trim()).filter(Boolean))];
  if (unique.length === 0) return [];
  if (unique.length === 1 && !taken.includes(baseName)) return [{ serverName: baseName, workspace: unique[0] }];

  const used = new Set(taken);

  // 撞名分组的顺序：按归一化路径字典序，纯函数、与传参顺序无关。
  const ordered = [...unique].sort((a, b) => normalizeDir(a).localeCompare(normalizeDir(b)));
  const bySlug = new Map();
  for (const dir of ordered) {
    const slug = slugForServer(dir);
    if (!bySlug.has(slug)) bySlug.set(slug, []);
    bySlug.get(slug).push(dir);
  }

  const assigned = new Map();
  for (const dir of ordered) {
    const slug = slugForServer(dir);
    const group = bySlug.get(slug);
    const position = group.indexOf(dir);
    // 同 slug 的组里，第一个不加后缀，其余加 -2、-3……
    const stem = position === 0 ? `${baseName}-${slug}` : `${baseName}-${slug}-${position + 1}`;
    let serverName = stem;
    let suffix = 2;
    while (used.has(serverName)) {
      serverName = `${stem}-${suffix}`;
      suffix += 1;
    }
    used.add(serverName);
    assigned.set(normalizeDir(dir), serverName);
  }

  // 输出按调用方给的顺序（提示词里读起来是他填的顺序），名字来自上面的稳定分配。
  return unique.map((workspace) => ({ serverName: assigned.get(normalizeDir(workspace)), workspace }));
}
