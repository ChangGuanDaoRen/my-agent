// 一个委员可以管多个工作区：每个工作区一份 my-workshop 工具（一个进程只认一个 --workshop）。
// 这里只算「哪个工作区用哪个 MCP 名字」，不碰进程：名字稳定、可读、和目录一一对应，
// 提示词和工具名才能对得上。写成纯函数是为了能单独测，也方便别处复用。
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

/**
 * 给一组工作区分配 MCP 服务名。
 * 第一个用原名（my-workshop），其余用 `原名-目录名`；撞名就加序号。
 * taken 是已经被占用的服务名（目录里注册过的），避免覆盖别的服务。
 */
export function workshopServers(baseName, workspaces = [], taken = []) {
  const used = new Set(taken);
  const unique = [...new Set((Array.isArray(workspaces) ? workspaces : []).map((item) => String(item ?? '').trim()).filter(Boolean))];
  return unique.map((workspace, index) => {
    let serverName = index === 0 ? baseName : `${baseName}-${slugForServer(workspace)}`;
    if (index > 0) {
      let suffix = 2;
      const stem = serverName;
      while (used.has(serverName)) {
        serverName = `${stem}-${suffix}`;
        suffix += 1;
      }
    }
    used.add(serverName);
    return { serverName, workspace };
  });
}
