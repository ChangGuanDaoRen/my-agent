// Goal Discovery 内置工具：模型可创建/修订 Goal、一次问一个澄清问题、记录回答、提出 Strategy 与 Plan、记录 checkpoint。
// 确认 Goal / 选 Strategy / 批准 Plan 不在这里暴露：必须由 Host 用户入口（API）调用 trusted 函数，模型不能自确认或自批准。
import {
  listGoals, getGoal, createGoal, updateGoal, askGoalQuestion, answerGoalQuestion,
  proposeStrategy, createPlan, revisePlan, recordCheckpoint,
  restoreGoalRevision, restorePlanRevision, isPlanApproved, openQuestion,
} from './goals.mjs';

function json(value) { return JSON.stringify(value, null, 2); }
function goalSummary(goal) {
  return {
    id: goal.id, sessionId: goal.sessionId || null, title: goal.title, status: goal.status, revision: goal.revision,
    goalConfirmed: goal.goalConfirmed, selectedStrategyId: goal.selectedStrategyId,
    openQuestion: openQuestion(goal) ? { id: openQuestion(goal).id, question: openQuestion(goal).question } : null,
    strategies: goal.strategies.map((s) => ({ id: s.id, title: s.title, status: s.status, recommended: s.recommended })),
    plans: goal.plans.map((p) => ({ id: p.id, title: p.title, revision: p.revision, status: p.status, approved: isPlanApproved(goal, p), stale: p.stale === true, executionStatus: p.executionStatus })),
    updatedAt: goal.updatedAt,
  };
}

export function createGoalTools({ memberDir = '', getSessionId = () => '' } = {}) {
  const sessionOf = (ctx = {}) => (typeof ctx?.sessionId === 'string' && ctx.sessionId) || (typeof getSessionId === 'function' ? getSessionId() : '') || '';
  return [
    {
      name: 'goal_list',
      description: '列出当前会话的 Goal 摘要（含状态、确认情况、Strategy/Plan 概要）。何时用：规划前确认是否已有进行中的目标，避免重复创建。',
      parameters: { type: 'object', properties: { allSessions: { type: 'boolean', description: 'true 时列出该委员所有会话的 Goal；默认只列当前会话' } } },
      execute: async (args = {}, ctx = {}) => {
        const sessionId = sessionOf(ctx);
        const goals = listGoals(memberDir, { sessionId, includeAllSessions: args?.allSessions === true });
        return json({ sessionId: sessionId || null, goals: goals.map(goalSummary) });
      },
    },
    {
      name: 'goal_get',
      description: '读取一个 Goal 的完整结构化数据（含 revisions、questions、strategies、plans 与 checkpoint 历史）。何时用：需要在已有目标上继续澄清或规划时。',
      parameters: { type: 'object', required: ['goalId'], properties: { goalId: { type: 'string', description: 'Goal id（g-...）' } } },
      execute: async (args = {}) => json(getGoal(memberDir, args?.goalId)),
    },
    {
      name: 'goal_create',
      description: '创建一个结构化 Goal（目标草案），返回 goalId 与当前版本。何时用：规划模式里用户给出初始想法后，先把你理解的目标固化成 Goal，不要直接开始拆任务。',
      parameters: {
        type: 'object', required: ['title'],
        properties: {
          title: { type: 'string', description: '目标标题' },
          problem: { type: 'string', description: '要解决的问题' },
          desiredOutcome: { type: 'string', description: '预期结果' },
          scope: { type: 'array', items: { type: 'string' }, description: '范围' },
          constraints: { type: 'array', items: { type: 'string' }, description: '约束' },
          acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: '验收标准' },
          unknowns: { type: 'array', items: { type: 'string' }, description: '仍不确定、需要澄清的点' },
          risks: { type: 'array', items: { type: 'string' }, description: '已知风险' },
          priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
        },
      },
      execute: async (args = {}, ctx = {}) => {
        const goal = await createGoal({ memberDir, sessionId: sessionOf(ctx), input: args });
        return json({ goal: goalSummary(goal), note: 'Goal 已创建为草案；需要用户通过 Host 确认目标后才能选 Strategy / 生成 Plan。' });
      },
    },
    {
      name: 'goal_update',
      description: '修订 Goal 内容（产生新 Revision）。何时用：用户回答澄清问题或补充要求后更新目标；修订会清空旧的目标确认与策略选择，并把关联旧计划标为过期（不删除）。不能改 status/确认状态。',
      parameters: {
        type: 'object', required: ['goalId'],
        properties: {
          goalId: { type: 'string' }, title: { type: 'string' }, problem: { type: 'string' }, desiredOutcome: { type: 'string' },
          scope: { type: 'array', items: { type: 'string' } }, constraints: { type: 'array', items: { type: 'string' } },
          acceptanceCriteria: { type: 'array', items: { type: 'string' } }, unknowns: { type: 'array', items: { type: 'string' } },
          risks: { type: 'array', items: { type: 'string' } }, priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
          reason: { type: 'string', description: '本次修订原因' },
        },
      },
      execute: async (args = {}) => {
        const { goalId, reason, ...patch } = args ?? {};
        const goal = await updateGoal({ memberDir, goalId, patch, reason });
        return json(goalSummary(goal));
      },
    },
    {
      name: 'goal_ask',
      description: '向用户提出一个最有价值的澄清问题（Goal Discovery）。何时用：某缺失信息会实质改变执行方案时；同一时间只能有一个未回答的问题，先根据用户回答调用 goal_answer，不要一次抛多个问题。',
      parameters: {
        type: 'object', required: ['goalId', 'question'],
        properties: {
          goalId: { type: 'string' }, question: { type: 'string', description: '一次只问这一个问题' },
          why: { type: 'string', description: '为什么需要这个信息（会改变什么方案）' },
          options: { type: 'array', items: { type: 'string' }, description: '可选：给用户的候选答案' },
        },
      },
      execute: async (args = {}) => {
        const { goal, question } = await askGoalQuestion({ memberDir, goalId: args?.goalId, question: args?.question, why: args?.why, options: args?.options });
        return json({ question, goal: goalSummary(goal) });
      },
    },
    {
      name: 'goal_answer',
      description: '记录用户对当前澄清问题的回答（不代替用户确认目标）。何时用：用户回复后把回答记进 Goal，再视情况 goal_update 更新目标并总结。',
      parameters: {
        type: 'object', required: ['goalId', 'answer'],
        properties: { goalId: { type: 'string' }, questionId: { type: 'string' }, answer: { type: 'string' } },
      },
      execute: async (args = {}) => {
        const { goal, question } = await answerGoalQuestion({ memberDir, goalId: args?.goalId, questionId: args?.questionId, answer: args?.answer });
        return json({ question, goal: goalSummary(goal) });
      },
    },
    {
      name: 'strategy_propose',
      description: '为 Goal 提出一条可选 Strategy（实现路径），写清摘要、优点、缺点、依赖与风险。何时用：目标已足够清晰时提出可行路径供用户选择；不要替用户选定。',
      parameters: {
        type: 'object', required: ['goalId', 'title', 'summary'],
        properties: {
          goalId: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' },
          pros: { type: 'array', items: { type: 'string' } }, cons: { type: 'array', items: { type: 'string' } },
          dependencies: { type: 'array', items: { type: 'string' } }, risks: { type: 'array', items: { type: 'string' } },
          recommended: { type: 'boolean' },
        },
      },
      execute: async (args = {}) => {
        const { goalId, ...strategy } = args ?? {};
        const result = await proposeStrategy({ memberDir, goalId, strategy });
        return json({ strategy: result.strategy, goal: goalSummary(result.goal) });
      },
    },
    {
      name: 'plan_create',
      description: '在用户确认 Goal 且选定 Strategy 后创建结构化 Plan（关联当前 Goal Revision 与 Strategy），初始状态为待用户批准。Plan 不等于 Workflow；只有确实需要确定性多步执行时才进一步转成 agent-toolkit Workflow。',
      parameters: {
        type: 'object', required: ['goalId', 'title', 'steps'],
        properties: {
          goalId: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' },
          steps: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, acceptance: { type: 'string' }, capability: { type: 'string' } } } },
          risks: { type: 'array', items: { type: 'string' } },
        },
      },
      execute: async (args = {}) => {
        const { goalId, ...plan } = args ?? {};
        const result = await createPlan({ memberDir, goalId, plan });
        return json({ plan: result.plan, goal: goalSummary(result.goal), note: 'Plan 处于 proposed；需要用户通过 Host 批准执行后才可 checkpoint/执行。' });
      },
    },
    {
      name: 'plan_revise',
      description: '修订已有 Plan（新 Plan Revision；清空旧批准并重新等待用户批准）。何时用：用户否决计划，或执行结果表明原计划不可行需要重新规划。不能改批准/执行状态。',
      parameters: {
        type: 'object', required: ['goalId', 'planId'],
        properties: {
          goalId: { type: 'string' }, planId: { type: 'string' },
          title: { type: 'string' }, summary: { type: 'string' },
          steps: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, acceptance: { type: 'string' }, capability: { type: 'string' } } } },
          risks: { type: 'array', items: { type: 'string' } },
          reason: { type: 'string' },
        },
      },
      execute: async (args = {}) => {
        const { goalId, planId, reason, ...patch } = args ?? {};
        const result = await revisePlan({ memberDir, goalId, planId, patch, reason });
        return json({ plan: result.plan, goal: goalSummary(result.goal) });
      },
    },
    {
      name: 'goal_checkpoint',
      description: '在已获用户批准并有效的 Plan 上记录执行阶段/结果（可关联 agent-toolkit 的 workspace/runId），以及时更新 Goal/Plan 状态。未批准或已过期的 Plan 会被拒绝。',
      parameters: {
        type: 'object', required: ['goalId', 'planId'],
        properties: {
          goalId: { type: 'string' }, planId: { type: 'string' },
          note: { type: 'string' }, status: { type: 'string', enum: ['in_progress', 'succeeded', 'failed', 'blocked'] },
          resultSummary: { type: 'string' },
          execution: { type: 'object', properties: { tool: { type: 'string' }, workspace: { type: 'string' }, runId: { type: 'string' } } },
        },
      },
      execute: async (args = {}) => {
        const { goalId, planId, ...rest } = args ?? {};
        const result = await recordCheckpoint({ memberDir, goalId, planId, ...rest });
        return json({ checkpoint: result.checkpoint, plan: result.plan, goal: goalSummary(result.goal) });
      },
    },
    {
      name: 'goal_history',
      description: '查看 Goal 与（可选）某个 Plan 的 Revision 历史；用于恢复或核对版本。',
      parameters: { type: 'object', required: ['goalId'], properties: { goalId: { type: 'string' }, planId: { type: 'string' } } },
      execute: async (args = {}) => {
        const goal = getGoal(memberDir, args?.goalId);
        const out = { goalId: goal.id, currentRevision: goal.revision, revisions: goal.revisions.map((r) => ({ revision: r.revision, at: r.at, reason: r.reason })) };
        if (args?.planId) {
          const plan = goal.plans.find((p) => p.id === args.planId);
          if (!plan) throw new Error(`PLAN_NOT_FOUND:${args.planId}`);
          out.plan = { planId: plan.id, currentRevision: plan.revision, revisions: plan.revisions.map((r) => ({ revision: r.revision, at: r.at, reason: r.reason })) };
        }
        return json(out);
      },
    },
    {
      name: 'goal_restore',
      description: '把 Goal 内容恢复到某个历史 Revision（作为新 Revision 写入，保留历史；会清空确认/策略并把旧计划标过期，不会批准任何执行）。',
      parameters: { type: 'object', required: ['goalId', 'revision'], properties: { goalId: { type: 'string' }, revision: { type: 'number' }, reason: { type: 'string' } } },
      execute: async (args = {}) => json(goalSummary(await restoreGoalRevision({ memberDir, goalId: args?.goalId, revision: args?.revision, reason: args?.reason }))),
    },
    {
      name: 'plan_restore',
      description: '把 Plan 内容恢复到某个历史 Revision（作为新 Revision，清空旧批准并重新等待用户批准；要求当前 Goal 已确认且策略已选定）。',
      parameters: { type: 'object', required: ['goalId', 'planId', 'revision'], properties: { goalId: { type: 'string' }, planId: { type: 'string' }, revision: { type: 'number' }, reason: { type: 'string' } } },
      execute: async (args = {}) => {
        const result = await restorePlanRevision({ memberDir, goalId: args?.goalId, planId: args?.planId, revision: args?.revision, reason: args?.reason });
        return json({ plan: result.plan, goal: goalSummary(result.goal) });
      },
    },
  ];
}
