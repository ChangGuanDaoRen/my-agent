// 研究规划（会话模式，所有委员可用）：研究阶段与规划阶段共享同一会话上下文，不重复读资料，不执行实际修改。
// 这里只做状态与提示词/工具门禁；Goal/Strategy/Plan 仍归 my-agent，Workflow 仍归 agent-toolkit。
export const RESEARCH_PLAN_STATES = [
  'not_started', 'researching', 'research_done', 'planning',
  'plan_pending', 'plan_confirmed', 'waiting_info', 'cancelled', 'failed',
];

export const RESEARCH_PLAN_STATE_LABELS = {
  not_started: '尚未开始',
  researching: '研究中',
  research_done: '研究完成',
  planning: '规划中',
  plan_pending: '计划待确认',
  plan_confirmed: '计划已确认',
  waiting_info: '等待补充信息',
  cancelled: '已取消',
  failed: '失败',
};

export function normalizeResearchPlan(raw = {}) {
  const state = RESEARCH_PLAN_STATES.includes(raw?.status) ? raw.status : (raw?.phase === 'planning' ? 'planning' : 'not_started');
  return {
    status: state,
    phase: raw?.phase === 'planning' ? 'planning' : 'research',
    updatedAt: raw?.updatedAt ?? null,
    goalId: raw?.goalId ?? null,
    note: raw?.note ?? '',
  };
}

export function applyResearchPlanAction(current, action, now = new Date().toISOString()) {
  const base = normalizeResearchPlan(current);
  const next = { ...base, updatedAt: now };
  switch (String(action ?? '')) {
    case 'start_research': return { ...next, phase: 'research', status: 'researching' };
    case 'start_planning': return { ...next, phase: 'planning', status: 'planning' };
    case 'cancel': return { ...next, status: 'cancelled' };
    case 'reset': return { ...next, phase: 'research', status: 'not_started' };
    case 'waiting_info': return { ...next, status: 'waiting_info' };
    case 'research_done': return { ...next, status: 'research_done' };
    case 'failed': return { ...next, status: 'failed' };
    default: return base;
  }
}

// 研究阶段：只允许读/问/目标澄清；规划阶段才允许提出策略、创建/修订 Plan。
const PLANNING_ONLY_TOOLS = new Set(['strategy_propose', 'plan_create', 'plan_revise', 'plan_restore', 'write_plan']);

export function finalizeResearchPlanAfterTurn(current, { ok = true, aborted = false, hasOpenQuestion = false, hasPendingPlan = false, hasApprovedPlan = false, error = false, now = new Date().toISOString() } = {}) {
  const base = normalizeResearchPlan(current);
  const next = { ...base, updatedAt: now };
  if (aborted) return { ...next, status: 'cancelled' };
  if (!ok || error) return { ...next, status: 'failed' };
  if (hasApprovedPlan) return { ...next, status: 'plan_confirmed' };
  if (hasPendingPlan) return { ...next, status: 'plan_pending', phase: 'planning' };
  if (hasOpenQuestion) return { ...next, status: 'waiting_info' };
  if (base.phase === 'planning') return { ...next, status: base.status === 'planning' ? 'research_done' : base.status };
  return { ...next, status: 'research_done' };
}

export function isResearchPlanToolAllowed(tool, stage = 'research') {
  const name = String(tool?.name ?? '');
  if (name === '') return false;
  if (stage !== 'planning') {
    const short = name.startsWith('mcp__') ? name.slice(name.indexOf('__', 5) + 2) : name;
    if (PLANNING_ONLY_TOOLS.has(short)) return false;
  }
  return true;
}

export const RESEARCH_PLAN_SECTION = [
  '## 当前模式：研究规划（会话模式；先研究，再规划；不执行实际修改）',
  '- 核心流程沿用 Host 的 Goal Discovery → Strategy → Plan；Plan 不等于 Workflow，也不是每个 Plan 都要变成 agent-toolkit Workflow。',
  '- 研究规划是会话模式（所有中央委员都能开启）。两个阶段共享同一会话上下文，规划阶段直接复用已核实研究结果，不要重复读取全部资料。',
  '- 研究阶段：信息检索、文件阅读、代码审计、资料整理、技术研究、证据收集；明确区分事实、推断和未知；输出研究报告，不修改项目、不执行命令、不部署。',
  '- 规划阶段：基于研究结果明确目标、比较方案、选推荐方案、拆分任务、分析依赖、识别风险、确定验收标准，形成可执行 Plan。',
  '- 工具门禁：两阶段都禁止实际修改/执行工具；研究阶段还禁止 strategy_propose / plan_create / plan_revise / write_plan（只研究不规划时直接给研究报告）。',
  '- 结构化产出用 goal_* / strategy_propose / plan_*（规划阶段）与旧 write_plan 草稿（兼容）；目标确认、选策略、批准计划仍只走 Host 用户入口，模型不能自行确认/批准。',
  '- 流程：识别目标与不确定性 → 必要时 goal_create/goal_update → 一次只问一个最有价值的问题（goal_ask/goal_answer）→ 研究并总结证据 → 用户切到规划阶段或批准后提出方案/Plan → 等用户确认/批准后再进入执行阶段。',
  '- 研究规划不等于执行：Plan 可以作为执行阶段输入，但不是 agent-toolkit Workflow；真正改项目/跑命令/部署必须另起执行阶段并由用户明确发起或批准。',
  '- 中途目标变化时保留已有有效研究并更新计划；已有 Plan 可重新评估/修订，保留旧 Revision。',
  '- 规划阶段结束就停：聊天里给研究问题/证据/未决问题、推荐方案、任务拆解、依赖/风险/验收标准，不把全文抄一遍。',
].join(String.fromCharCode(10));
