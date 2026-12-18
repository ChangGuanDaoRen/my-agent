// Context 分区与预算编排：把发给模型的上下文拆成有来源、优先级、信任级别、预算与策略的分区。
//
// 约束：system / persona / rules / output_reserve 是「不可妥协」分区（mandatory=true）：
//   预算不足时只能提示或压缩可压缩分区，绝不能静默裁剪规则与权限约束。
// 这个模块只做纯计算（不读写文件），供 agent 主循环与 /context API 使用。
import { compactBudget } from './budget.mjs';
import { estimateCharsTokens, TOKEN_SOURCE_ESTIMATE } from './tokens.mjs';

export const CONTEXT_SECTION_IDS = [
  'system', 'persona', 'rules', 'task',
  'recent_history', 'compressed_history', 'retrieved_context', 'memory',
  'skills', 'tool_schema', 'tool_output', 'attachments', 'external_data', 'output_reserve',
];

/**
 * 分区定义：
 *   priority     数字越大越优先保留
 *   trustLevel   host（Host 生成/强制执行）| member（委员自己的文件）| external（外部内容，仅参考资料）
 *   loadPolicy   always | metadata-only | on-demand | task-match | explicit | lifecycle
 *   compressible 是否可被摘要压缩
 *   droppable    是否可在预算不足时丢弃（mandatory 分区永远 false）
 *   recoverable  丢弃/压缩后能否从原文或来源重新取得
 *   scope        turn | session | member | global
 *   tokenBudget  软预算上限（null 表示不设上限；mandatory 分区不设上限）
 */
export const SECTION_DEFINITIONS = {
  system: { label: '系统与运行环境', source: 'host/system（运行环境/执行引擎/偏好）', priority: 100, trustLevel: 'host', loadPolicy: 'always', compressible: false, droppable: false, recoverable: true, scope: 'turn', tokenBudget: null, mandatory: true },
  persona: { label: '人格与核心记忆', source: 'member/persona.md + memory/core.md', priority: 95, trustLevel: 'member', loadPolicy: 'always', compressible: false, droppable: false, recoverable: true, scope: 'member', tokenBudget: null, mandatory: true },
  rules: { label: '规则与权限口径', source: 'agent-rules + 项目 AGENTS.md', priority: 90, trustLevel: 'host', loadPolicy: 'always', compressible: false, droppable: false, recoverable: true, scope: 'global', tokenBudget: null, mandatory: true },
  task: { label: '当前任务与交接/目标', source: 'session/执行上下文/brief/handoff/goals', priority: 85, trustLevel: 'host', loadPolicy: 'always', compressible: true, droppable: false, recoverable: true, scope: 'session', tokenBudget: 4000, mandatory: false },
  recent_history: { label: '最近对话历史', source: 'kernel/<sid>.jsonl（活动投影）', priority: 80, trustLevel: 'member', loadPolicy: 'always', compressible: true, droppable: false, recoverable: true, scope: 'session', tokenBudget: null, mandatory: false },
  compressed_history: { label: '压缩摘要块', source: 'Context Manager 压缩块', priority: 75, trustLevel: 'member', loadPolicy: 'always', compressible: false, droppable: false, recoverable: true, scope: 'session', tokenBudget: null, mandatory: false },
  memory: { label: '记忆检索结果', source: 'memory MCP 预取（参考资料）', priority: 70, trustLevel: 'external', loadPolicy: 'on-demand', compressible: true, droppable: true, recoverable: true, scope: 'member', tokenBudget: 2000, mandatory: false },
  retrieved_context: { label: '检索到的参考资料', source: 'Context Sources（project-docs / KB / web 等）', priority: 60, trustLevel: 'external', loadPolicy: 'on-demand', compressible: true, droppable: true, recoverable: true, scope: 'session', tokenBudget: 3000, mandatory: false },
  skills: { label: 'Skills 索引', source: 'agent-skills 索引（按需 skill_load）', priority: 65, trustLevel: 'member', loadPolicy: 'metadata-only', compressible: true, droppable: true, recoverable: true, scope: 'member', tokenBudget: 1500, mandatory: false },
  tool_schema: { label: '工具 Schema', source: 'MCP 工具 Schema + 服务自述', priority: 68, trustLevel: 'host', loadPolicy: 'metadata-only', compressible: false, droppable: false, recoverable: true, scope: 'session', tokenBudget: 6000, mandatory: false },
  tool_output: { label: '工具输出', source: '会话历史里的工具结果（可回溯原文）', priority: 55, trustLevel: 'external', loadPolicy: 'on-demand', compressible: true, droppable: true, recoverable: true, scope: 'session', tokenBudget: 6000, mandatory: false },
  attachments: { label: '附件', source: 'data/uploads', priority: 50, trustLevel: 'external', loadPolicy: 'explicit', compressible: false, droppable: true, recoverable: true, scope: 'session', tokenBudget: 12000, mandatory: false },
  external_data: { label: '外部数据', source: '外部来源（按需）', priority: 30, trustLevel: 'external', loadPolicy: 'on-demand', compressible: true, droppable: true, recoverable: true, scope: 'session', tokenBudget: 2000, mandatory: false },
  output_reserve: { label: '输出预留', source: 'llm.maxTokens', priority: 100, trustLevel: 'host', loadPolicy: 'always', compressible: false, droppable: false, recoverable: true, scope: 'turn', tokenBudget: null, mandatory: true },
};

/** Prompt Composer 的 section id → 编排分区 id。 */
export function mapPromptSectionId(id) {
  switch (id) {
    case 'identity': return 'persona';
    case 'rules': return 'rules';
    case 'priority': return 'rules';
    case 'skills': return 'skills';
    case 'environment':
    case 'execution-engine':
    case 'brief':
    case 'remember':
    case 'memory-instructions':
    case 'preferences':
    case 'handoff':
    case 'goals':
    case 'research-plan':
      return 'task';
    case 'mcp-instructions': return 'tool_schema';
    case 'memory-prefetch': return 'memory';
    default: return 'system';
  }
}

function defOf(id) {
  return SECTION_DEFINITIONS[id] ?? { label: id, priority: 40, trustLevel: 'external', loadPolicy: 'on-demand', compressible: true, droppable: true, recoverable: true, scope: 'session', tokenBudget: null, mandatory: false };
}

/**
 * 生成上下文分区计划（全部为本地估算，source=estimate）。
 * parts: { [sectionId]: { tokens, source? } } 或数组 [{ id, tokens, source? }]
 */
export function buildContextPlan({ llm = {}, parts = {}, extra = {} } = {}) {
  const budget = compactBudget(llm);
  const entries = Array.isArray(parts) ? parts : Object.entries(parts).map(([id, value]) => ({ id, ...(typeof value === 'number' ? { tokens: value } : value) }));
  const byId = new Map();
  for (const item of entries) {
    if (!item || typeof item.id !== 'string') continue;
    const id = CONTEXT_SECTION_IDS.includes(item.id) ? item.id : 'external_data';
    const used = Math.max(0, Math.round(Number(item.tokens) || 0));
    byId.set(id, (byId.get(id) ?? 0) + used);
  }
  const sections = CONTEXT_SECTION_IDS.map((id) => {
    const def = defOf(id);
    const usedTokens = id === 'output_reserve'
      ? Math.max(0, Math.floor(Number(llm.maxTokens) || 0))
      : (byId.get(id) ?? 0);
    const tokenBudget = id === 'recent_history'
      ? (budget.triggerTokens ?? null)
      : def.tokenBudget;
    return {
      id,
      label: def.label,
      source: extra.sources?.[id] ?? def.source,
      priority: def.priority,
      trustLevel: def.trustLevel,
      tokenBudget,
      usedTokens,
      loadPolicy: def.loadPolicy,
      compressible: def.compressible,
      droppable: def.droppable,
      recoverable: def.recoverable,
      scope: def.scope,
      mandatory: Boolean(def.mandatory),
      overBudget: tokenBudget !== null && usedTokens > tokenBudget,
      tokenSource: TOKEN_SOURCE_ESTIMATE,
    };
  });
  const totalUsed = sections.reduce((sum, section) => sum + section.usedTokens, 0);
  const window = budget.contextWindow;
  const usable = window ? Math.max(0, window - sections.find((s) => s.id === 'output_reserve').usedTokens) : null;
  const overWindow = window ? totalUsed > window : false;
  const suggestions = [];
  if (overWindow || sections.some((section) => section.overBudget)) {
    // 只建议处理可压缩/可丢弃分区；mandatory 分区永不出现在建议里。
    const candidates = sections
      .filter((section) => !section.mandatory && (section.compressible || section.droppable))
      .sort((a, b) => a.priority - b.priority);
    let need = overWindow ? totalUsed - window : 0;
    for (const section of candidates) {
      if (!overWindow && !section.overBudget) continue;
      const excess = overWindow ? Math.min(section.usedTokens, Math.max(0, need)) : Math.max(0, section.usedTokens - (section.tokenBudget ?? section.usedTokens));
      if (excess <= 0) continue;
      suggestions.push({
        action: section.compressible ? 'compress_or_drop' : 'drop',
        section: section.id,
        priority: section.priority,
        canSaveTokens: excess,
      });
      need = Math.max(0, need - excess);
      if (!overWindow) continue;
    }
    if (overWindow && need > 0) suggestions.push({ action: 'compact_history', section: 'recent_history', priority: 80, canSaveTokens: need, note: '历史压缩由 Context Manager 自动/手动压缩处理；规则与权限不会被裁剪' });
  }
  return {
    window,
    usable,
    outputReserve: sections.find((s) => s.id === 'output_reserve').usedTokens,
    triggerTokens: budget.triggerTokens,
    sections,
    totalUsed,
    windowRatio: window ? totalUsed / window : null,
    overWindow,
    suggestions,
    note: '全部为本地估算（source=estimate）；真实占用以模型返回的 usage.prompt_tokens 为准。mandatory 分区（system/persona/rules/output_reserve）不会因预算被裁剪。',
  };
}

/** 从分区计划里选出可丢弃的分区（永远不含 mandatory；只返回可丢弃且超出预算的）。 */
export function selectDroppableSections(plan, { targetTokens = 0 } = {}) {
  if (!plan || !Array.isArray(plan.sections)) return [];
  const dropped = [];
  let total = plan.totalUsed;
  const candidates = plan.sections
    .filter((section) => section.droppable && !section.mandatory && section.usedTokens > 0)
    .sort((a, b) => a.priority - b.priority);
  for (const section of candidates) {
    if (total <= targetTokens) break;
    dropped.push(section.id);
    total -= section.usedTokens;
  }
  return dropped;
}

/** 把 Prompt Composer 的 meta.sections 映射进编排分区（tokens 为本地估算）。 */
export function partsFromPromptSections(sections = []) {
  const parts = {};
  for (const section of Array.isArray(sections) ? sections : []) {
    const id = mapPromptSectionId(section.id);
    const tokens = Number.isFinite(Number(section.tokens)) ? Number(section.tokens) : estimateCharsTokens(section.chars ?? 0);
    parts[id] = (parts[id] ?? 0) + tokens;
  }
  return parts;
}
