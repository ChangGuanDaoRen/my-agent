// Context Sources：外部上下文提供者的统一接口（为 Memory / 项目文档 / Git / 知识库 / 数据库 / MCP Resources / Web Search 预留）。
//
// 设计要点：
//   - 每个 Source 是独立提供者：{ id, kind, name, scope, trustLevel, loadPolicy, priority, enabled, retrieve(query, opts) }。
//   - retrieve 返回 [{ text, ref, title?, score? }]，由调用方注入「retrieved_context」分区（信任级别默认 external，只是参考资料）。
//   - 单个 Source 失败/超时不能拖垮其他 Source；不在这里写 Memory 数据库或改 Host 权限。
//   - 当前内置一个本地项目文档 Source（只读 Markdown/文本）；其余 kind 只登记元数据，等真实需求再接。
import fs from 'node:fs';
import path from 'node:path';

export const CONTEXT_SOURCE_KINDS = ['memory', 'project-docs', 'git', 'knowledge-base', 'database', 'mcp-resources', 'web-search', 'external-docs'];
const TRUST_LEVELS = ['trusted', 'verified', 'unverified', 'external'];
const LOAD_POLICIES = ['always', 'metadata-only', 'on-demand', 'task-match', 'explicit', 'lifecycle'];
const SKIP_DIRS = new Set(['node_modules', '.git', '.agent-toolkit', '.my-workshop', '.archive', 'dist', 'build']);

export function normalizeContextSource(input = {}) {
  const id = String(input.id ?? '').trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) throw new Error(`CONTEXT_SOURCE_BAD_ID:${id || '(空)'}`);
  const kind = String(input.kind ?? 'project-docs');
  if (!CONTEXT_SOURCE_KINDS.includes(kind) && kind !== 'custom') throw new Error(`CONTEXT_SOURCE_BAD_KIND:${kind}`);
  return {
    id,
    kind,
    name: String(input.name ?? id),
    description: String(input.description ?? ''),
    scope: String(input.scope ?? 'session'),
    trustLevel: TRUST_LEVELS.includes(input.trustLevel) ? input.trustLevel : 'external',
    loadPolicy: LOAD_POLICIES.includes(input.loadPolicy) ? input.loadPolicy : 'on-demand',
    priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : 40,
    enabled: input.enabled !== false,
    retrieve: typeof input.retrieve === 'function' ? input.retrieve : null,
  };
}

function publicSource(source) {
  const { retrieve: _retrieve, ...rest } = source;
  return { ...rest, retrievable: typeof source.retrieve === 'function' };
}

export function createContextSourceRegistry({ sources = [] } = {}) {
  const map = new Map();
  const register = (input) => {
    const source = normalizeContextSource(input);
    map.set(source.id, source);
    return publicSource(source);
  };
  for (const source of sources) register(source);
  return {
    register,
    remove: (id) => map.delete(String(id)),
    get: (id) => map.get(String(id)) ?? null,
    list: () => [...map.values()].sort((a, b) => b.priority - a.priority).map(publicSource),
    /**
     * 并行向启用的 Sources 检索；单个失败只记入 errors，不影响其他来源。
     * 返回 { items: [{ sourceId, kind, trustLevel, priority, text, ref, title }], errors, budgetChars, truncated }
     */
    async retrieve(query, { limit = 5, budgetChars = 4000, signal, perSource = 3 } = {}) {
      const q = String(query ?? '').trim();
      if (q === '') return { items: [], errors: [], budgetChars, truncated: false };
      const active = [...map.values()].filter((source) => source.enabled && typeof source.retrieve === 'function');
      const errors = [];
      const collected = [];
      const results = await Promise.allSettled(active.map(async (source) => {
        if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
        const out = await source.retrieve(q, { limit: perSource, signal });
        return (Array.isArray(out) ? out : []).slice(0, perSource).map((item) => ({
          sourceId: source.id,
          kind: source.kind,
          trustLevel: source.trustLevel,
          priority: source.priority,
          title: String(item?.title ?? ''),
          ref: String(item?.ref ?? ''),
          text: String(item?.text ?? ''),
          score: Number.isFinite(Number(item?.score)) ? Number(item.score) : 0,
        }));
      }));
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') collected.push(...result.value);
        else errors.push({ sourceId: active[index].id, error: String(result.reason?.message ?? result.reason) });
      });
      collected.sort((a, b) => b.priority - a.priority || b.score - a.score);
      const items = [];
      let used = 0;
      let truncated = false;
      for (const item of collected) {
        if (items.length >= limit) { truncated = true; break; }
        if (used + item.text.length > budgetChars) {
          const room = Math.max(0, budgetChars - used);
          if (room < 80) { truncated = true; break; }
          items.push({ ...item, text: `${item.text.slice(0, room)}…` });
          used = budgetChars;
          truncated = true;
          continue;
        }
        items.push(item);
        used += item.text.length;
      }
      return { items, errors, budgetChars, usedChars: used, truncated };
    },
  };
}

function walkDocs(dirs, maxFiles, maxBytes) {
  const files = [];
  let bytes = 0;
  const visit = (dir, depth = 0) => {
    if (files.length >= maxFiles || depth > 6) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { visit(full, depth + 1); continue; }
      if (!entry.isFile() || !/\.(?:md|markdown|txt)$/i.test(entry.name)) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.size > 512 * 1024 || bytes + stat.size > maxBytes) continue;
        bytes += stat.size;
        files.push(full);
      } catch { /* 跳过读不到的文件 */ }
    }
  };
  for (const dir of dirs) visit(path.resolve(dir));
  return files;
}

/**
 * 本地项目文档 Context Source（只读 .md/.txt）：
 * 按关键词命中行给片段（前后各 120 字），不读二进制、不越出给定目录。
 */
export function createProjectDocsSource({ id = 'project-docs', name = '项目文档', dirs = [], priority = 45, maxFiles = 80, maxBytes = 400 * 1024 } = {}) {
  const roots = (Array.isArray(dirs) ? dirs : [dirs]).map(String).filter(Boolean).map((dir) => path.resolve(dir));
  return normalizeContextSource({
    id, kind: 'project-docs', name, priority, trustLevel: 'external', loadPolicy: 'on-demand', scope: 'project',
    retrieve(query, { limit = 3 } = {}) {
      const keywords = String(query ?? '').toLowerCase().split(/\s+/).filter((word) => word.length >= 2).slice(0, 6);
      if (keywords.length === 0 || roots.length === 0) return [];
      const hits = [];
      for (const file of walkDocs(roots, maxFiles, maxBytes)) {
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        const lowered = text.toLowerCase();
        let score = 0;
        let at = -1;
        for (const word of keywords) {
          const index = lowered.indexOf(word);
          if (index >= 0) { score += 1; if (at < 0 || index < at) at = index; }
        }
        if (score === 0) continue;
        const from = Math.max(0, at - 120);
        const snippet = text.slice(from, Math.min(text.length, at + 480)).replace(/\s+/g, ' ').trim();
        hits.push({ title: path.basename(file), ref: file, text: snippet, score });
      }
      return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, limit));
    },
  });
}

/** 读取 data/context-sources.json 里的来源声明（只登记元数据；有 retrieve 的内置 kind 才可检索）。 */
export function loadConfiguredContextSources(root, { registry = null } = {}) {
  const file = path.join(root, 'data', 'context-sources.json');
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { sources: [], errors: [] }; }
  const list = Array.isArray(parsed?.sources) ? parsed.sources : [];
  const sources = [];
  const errors = [];
  for (const item of list) {
    try {
      const descriptor = normalizeContextSource(item);
      if (descriptor.kind === 'project-docs' && !descriptor.retrieve) {
        const dirs = Array.isArray(item.dirs) ? item.dirs : (item.path ? [item.path] : []);
        const built = createProjectDocsSource({ id: descriptor.id, name: descriptor.name, dirs, priority: descriptor.priority });
        registry?.register(built);
        sources.push(publicSource(built));
      } else {
        if (registry) registry.register(descriptor);
        sources.push(publicSource(descriptor));
      }
    } catch (error) {
      errors.push({ id: String(item?.id ?? ''), error: String(error?.message ?? error) });
    }
  }
  return { sources, errors };
}
