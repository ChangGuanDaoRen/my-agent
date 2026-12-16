// 每轮自动取长期记忆背景（原 kernel/agent.mjs 的 prefetchMemory 拆出）。
// 只调用已连接的 memory MCP 工具；没有记忆 MCP 或检索失败不拖垮整轮。

const MEMORY_WEAK = new Set(['weak_coverage', 'topic_miss', 'topic_absent', 'low_confidence', 'no_match', 'budget_too_small', 'unconsolidated']);

const QUERY_STOP = [
  '我们', '你们', '他们', '我', '你', '他', '她', '它',
  '的', '了', '吗', '呢', '啊', '吧', '呀',
  '什么', '啥', '叫', '名字', '称呼',
  '直接答', '别调工具', '不要调工具', '帮我', '告诉我', '说一下', '一下',
  '能不能', '可不可以', '是不是', '到底', '究竟', '为什么', '怎么', '如何', '多少', '哪里', '谁',
  '查一下', '查查', '看看', '找找', '搜索', '请',
  '？', '?', '！', '!', '。', '，', ',', '、', '：', ':', '；', ';', '\n',
];

export function cleanQuery(text) {
  let out = String(text ?? '');
  for (const word of QUERY_STOP) out = out.split(word).join(' ');
  return out.replace(/\s+/g, ' ').trim();
}

export async function prefetchMemory(runtime, text) {
  const tools = Array.isArray(runtime?.tools) ? runtime.tools : [];
  const ctxTool = tools.find((item) => item.name === 'mcp__memory__memory_context');
  const searchTool = tools.find((item) => item.name === 'mcp__memory__memory_search');
  if (!ctxTool && !searchTool) return null;

  const task = String(text ?? '').slice(0, 300);
  const keywords = cleanQuery(task);
  let strong = null;

  if (ctxTool) {
    try {
      const raw = await ctxTool.execute({ task, budget: 1500 });
      const parsed = JSON.parse(String(raw ?? ''));
      const memories = Array.isArray(parsed.memories) ? parsed.memories : [];
      const weak = memories.length === 0 || (parsed.warnings ?? []).some((code) => MEMORY_WEAK.has(code));
      if (!weak) strong = parsed;
    } catch { /* 上下文检索失败就退到 search */ }
  }

  const lines = [];
  if (strong) {
    if (strong.context_summary) lines.push(`摘要：${strong.context_summary}`);
    for (const item of strong.memories ?? []) {
      lines.push(`- [${item.id}] ${item.title}`);
      if (item.body) lines.push(`  ${String(item.body).replace(/\s+/g, ' ').slice(0, 600)}`);
    }
    return lines.join(String.fromCharCode(10));
  }

  if (searchTool) {
    try {
      const raw = await searchTool.execute({ query: keywords || task, topK: 5 });
      const items = JSON.parse(String(raw ?? ''));
      for (const item of Array.isArray(items) ? items : []) {
        const snippet = String(item.snippet ?? '').replace(/\s+/g, ' ').slice(0, 160);
        lines.push(`- [${item.id}] ${item.title}（相关度 ${Number(item.score ?? 0).toFixed(0)}）${snippet ? `：${snippet}` : ''}`);
      }
    } catch { /* 检索失败就不注入 */ }
  }
  return lines.length > 0 ? lines.join(String.fromCharCode(10)) : null;
}
