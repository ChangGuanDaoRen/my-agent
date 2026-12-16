// Goal Discovery：结构化 Goal（版本/确认）→ Strategy（提出/用户选择）→ Plan（关联版本/用户批准）→ checkpoint。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createGoal, getGoal, updateGoal, askGoalQuestion, answerGoalQuestion,
  confirmGoal, proposeStrategy, selectStrategy, createPlan, revisePlan,
  approvePlan, rejectPlan, recordCheckpoint, isPlanApproved,
  restoreGoalRevision, restorePlanRevision, listGoals, openQuestion,
} from '../kernel/goals.mjs';
import { createGoalTools } from '../kernel/goal-tools.mjs';
import { createHostTools } from '../kernel/tools/index.mjs';
import { composeSystemPrompt } from '../kernel/prompt/composer.mjs';
import { isPlanAllowed } from '../kernel/mcp/policy.mjs';
import { PLAN_BLOCKED } from '../kernel/plan.mjs';

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-goals-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'member', 'memory'), { recursive: true });
  return dir;
}

test('Goal 数据模型与逐步澄清：一次只允许一个未回答问题，回答/修订产生新 Revision', () => {
  const base = scratch();
  const memberDir = path.join(base, 'member');
  let goal = createGoal({ memberDir, sessionId: 's-1', input: { title: '整理报告', desiredOutcome: '一份 2 页 PDF', unknowns: ['受众是谁'] } });
  assert.equal(goal.revision, 1);
  assert.equal(goal.status, 'clarifying');
  assert.equal(goal.goalConfirmed, false);
  const asked = askGoalQuestion({ memberDir, goalId: goal.id, question: '这份报告给谁看？', why: '决定详略与术语' });
  assert.equal(asked.question.answer, '');
  assert.equal(asked.goal.status, 'clarifying');
  assert.throws(() => askGoalQuestion({ memberDir, goalId: goal.id, question: '第二个问题' }), /GOAL_OPEN_QUESTION_EXISTS/);
  assert.throws(() => confirmGoal({ memberDir, goalId: goal.id }), /GOAL_HAS_OPEN_QUESTION/);
  const answered = answerGoalQuestion({ memberDir, goalId: goal.id, answer: '给导师看' });
  assert.equal(answered.question.answer, '给导师看');
  assert.equal(openQuestion(answered.goal), undefined);
  assert.throws(() => answerGoalQuestion({ memberDir, goalId: goal.id, answer: '重复' }), /GOAL_QUESTION_NOT_FOUND/);
  goal = updateGoal({ memberDir, goalId: goal.id, patch: { unknowns: [], title: '整理导师汇报报告' }, reason: '用户澄清受众' });
  assert.equal(goal.revision, answered.goal.revision + 1);
  assert.equal(goal.title, '整理导师汇报报告');
  assert.ok(goal.revisions.length >= 4);
  assert.equal(getGoal(memberDir, goal.id).revision, goal.revision);
  assert.equal(listGoals(memberDir, { sessionId: 's-1' }).length, 1);
  assert.equal(listGoals(memberDir, { sessionId: 's-other' }).length, 0);
});

test('权限与审批边界：模型不能确认/选策略/批准，Plan 需求 Goal 确认与 Strategy 选择，批准绑定版本', () => {
  const base = scratch();
  const memberDir = path.join(base, 'member');
  let goal = createGoal({ memberDir, sessionId: 's-1', input: { title: '实现功能', desiredOutcome: '可用 API' } });
  const planInput = { title: '直接开始', steps: [{ title: '写代码', acceptance: '测试通过' }] };
  assert.throws(() => createPlan({ memberDir, goalId: goal.id, plan: planInput }), /GOAL_NOT_CONFIRMED/);
  assert.throws(() => proposeStrategy({ memberDir, goalId: goal.id, strategy: { title: '', summary: 'x' } }), /STRATEGY_TITLE_REQUIRED/);
  const s1 = proposeStrategy({ memberDir, goalId: goal.id, strategy: { title: '方案 A', summary: '自己实现', pros: ['可控'], cons: ['慢'] } }).strategy;
  const s2 = proposeStrategy({ memberDir, goalId: goal.id, strategy: { title: '方案 B', summary: '复用现成服务', risks: ['外部依赖'] }, recommended: true }).strategy;
  assert.throws(() => selectStrategy({ memberDir, goalId: goal.id, strategyId: s1.id }), /GOAL_NOT_CONFIRMED/);
  goal = confirmGoal({ memberDir, goalId: goal.id, by: 'user' });
  assert.equal(goal.goalConfirmed, true);
  assert.equal(goal.status, 'goal_confirmed');
  assert.throws(() => createPlan({ memberDir, goalId: goal.id, plan: planInput }), /STRATEGY_NOT_SELECTED/);
  goal = selectStrategy({ memberDir, goalId: goal.id, strategyId: s2.id });
  assert.equal(goal.selectedStrategyId, s2.id);
  assert.equal(goal.status, 'strategy_selected');
  assert.equal(goal.strategies.find((s) => s.id === s2.id).status, 'selected');
  const created = createPlan({ memberDir, goalId: goal.id, plan: planInput });
  goal = created.goal;
  let plan = created.plan;
  assert.equal(plan.goalRevision, goal.revision);
  assert.equal(plan.strategyId, s2.id);
  assert.equal(plan.status, 'proposed');
  assert.equal(isPlanApproved(goal, plan), false);
  assert.throws(() => recordCheckpoint({ memberDir, goalId: goal.id, planId: plan.id, note: '偷偷开工' }), /PLAN_NOT_APPROVED/);
  // 模型不能通过 revise 直接改成批准/执行状态
  assert.throws(() => revisePlan({ memberDir, goalId: goal.id, planId: plan.id, patch: { approved: true } }), /PLAN_FIELD_FORBIDDEN/);
  assert.throws(() => revisePlan({ memberDir, goalId: goal.id, planId: plan.id, patch: { status: 'approved' } }), /PLAN_FIELD_FORBIDDEN/);
  const approved = approvePlan({ memberDir, goalId: goal.id, planId: plan.id, by: 'user', note: '可以执行' });
  goal = approved.goal; plan = approved.plan;
  assert.equal(plan.approved, true);
  assert.equal(plan.approval.scope, 'plan_execution');
  assert.equal(isPlanApproved(goal, plan), true);
  assert.equal(goal.status, 'approved');

  // 目标发生变化：确认/策略失效，旧计划标记过期但不能静默批准或继续 checkpoint
  const revised = updateGoal({ memberDir, goalId: goal.id, patch: { constraints: ['只能在周末做'] }, reason: '用户改约束' });
  goal = revised;
  assert.equal(goal.goalConfirmed, false);
  assert.equal(goal.selectedStrategyId, null);
  const stalePlan = goal.plans.find((p) => p.id === plan.id);
  assert.equal(stalePlan.stale, true);
  assert.equal(isPlanApproved(goal, stalePlan), false);
  assert.throws(() => approvePlan({ memberDir, goalId: goal.id, planId: plan.id }), /GOAL_NOT_CONFIRMED/);
  assert.throws(() => recordCheckpoint({ memberDir, goalId: goal.id, planId: plan.id, note: '继续' }), /PLAN_NOT_APPROVED/);
  // 重新确认 + 选策略 + 修订计划后重新批准
  goal = confirmGoal({ memberDir, goalId: goal.id });
  goal = selectStrategy({ memberDir, goalId: goal.id, strategyId: s2.id });
  const revisedPlan = revisePlan({ memberDir, goalId: goal.id, planId: plan.id, patch: { steps: [{ title: '周末实现', acceptance: '测试通过' }] }, reason: '适配新约束' });
  goal = revisedPlan.goal; plan = revisedPlan.plan;
  assert.equal(plan.revision, 2);
  assert.equal(plan.status, 'proposed');
  assert.equal(plan.stale, false);
  assert.equal(plan.goalRevision, goal.revision);
  assert.throws(() => recordCheckpoint({ memberDir, goalId: goal.id, planId: plan.id, note: '还没批' }), /PLAN_NOT_APPROVED/);
  goal = approvePlan({ memberDir, goalId: goal.id, planId: plan.id }).goal;
  const cp = recordCheckpoint({ memberDir, goalId: goal.id, planId: plan.id, note: '完成第一步', status: 'in_progress', execution: { tool: 'agent-toolkit', workspace: 'C:/work/a', runId: 'run-1' } });
  assert.equal(cp.plan.executionStatus, 'in_progress');
  assert.equal(cp.checkpoint.execution.runId, 'run-1');
  const done = recordCheckpoint({ memberDir, goalId: goal.id, planId: plan.id, note: '完成', status: 'succeeded', resultSummary: '测试通过' });
  assert.equal(done.plan.executionStatus, 'succeeded');
  assert.equal(done.plan.status, 'done');
  assert.equal(done.goal.status, 'done');
});

test('Plan 拒绝、恢复与版本：restore 生成新 Revision 并重新等待批准，历史保留', () => {
  const base = scratch();
  const memberDir = path.join(base, 'member');
  let goal = createGoal({ memberDir, sessionId: 's-1', input: { title: '恢复测试' } });
  goal = updateGoal({ memberDir, goalId: goal.id, patch: { desiredOutcome: '版本 2 目标' } });
  goal = confirmGoal({ memberDir, goalId: goal.id });
  const strat = proposeStrategy({ memberDir, goalId: goal.id, strategy: { title: '路径', summary: '一条路径' } }).strategy;
  goal = selectStrategy({ memberDir, goalId: goal.id, strategyId: strat.id });
  const created = createPlan({ memberDir, goalId: goal.id, plan: { title: '计划一', steps: ['步骤一'] } });
  goal = created.goal;
  let plan = created.plan;
  const revised = revisePlan({ memberDir, goalId: goal.id, planId: plan.id, patch: { steps: ['步骤一', '步骤二'] }, reason: '加一步' });
  goal = revised.goal; plan = revised.plan;
  assert.equal(plan.revision, 2);
  const rejected = rejectPlan({ memberDir, goalId: goal.id, planId: plan.id, reason: '先不做' });
  assert.equal(rejected.plan.status, 'rejected');
  assert.throws(() => approvePlan({ memberDir, goalId: goal.id, planId: plan.id }), /PLAN_REJECTED/);

  const restoredPlan = restorePlanRevision({ memberDir, goalId: goal.id, planId: plan.id, revision: 1 });
  plan = restoredPlan.plan; goal = restoredPlan.goal;
  assert.equal(plan.revision, 3);
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.status, 'proposed');
  assert.equal(plan.revisions.some((r) => r.revision === 1), true, '旧 Revision 历史不能丢');
  goal = approvePlan({ memberDir, goalId: goal.id, planId: plan.id }).goal;

  const oldRev = 2;
  const restoredGoal = restoreGoalRevision({ memberDir, goalId: goal.id, revision: oldRev });
  assert.equal(restoredGoal.desiredOutcome, '版本 2 目标');
  assert.equal(restoredGoal.goalConfirmed, false);
  assert.equal(restoredGoal.revision > oldRev, true);
  assert.equal(restoredGoal.revisions.length >= 4, true);
  assert.ok(restoredGoal.plans.find((p) => p.id === plan.id).stale);
});

test('Goal 工具与内置工具：所有 Goal/Plan 操作都可作为内置工具调用，但不暴露 confirm/select/approve', async () => {
  const base = scratch();
  const memberDir = path.join(base, 'member');
  const tools = createGoalTools({ memberDir, getSessionId: () => 's-tool' });
  const names = tools.map((t) => t.name);
  for (const forbidden of ['goal_confirm', 'strategy_select', 'plan_approve']) assert.equal(names.includes(forbidden), false);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const created = JSON.parse(await byName.get('goal_create').execute({ title: '工具流程', unknowns: ['范围'] }, { sessionId: 's-tool' }));
  const goalId = created.goal.id;
  assert.equal(created.goal.status, 'clarifying');
  const ask = JSON.parse(await byName.get('goal_ask').execute({ goalId, question: '范围？' }, { sessionId: 's-tool' }));
  const answered = JSON.parse(await byName.get('goal_answer').execute({ goalId, questionId: ask.question.id, answer: '只做本地' }, { sessionId: 's-tool' }));
  assert.equal(answered.question.answer, '只做本地');
  const updated = JSON.parse(await byName.get('goal_update').execute({ goalId, unknowns: [], scope: ['本地'] }, { sessionId: 's-tool' }));
  assert.equal(updated.revision, 4);
  const hist = JSON.parse(await byName.get('goal_history').execute({ goalId }));
  assert.ok(hist.revisions.length >= 3);
  // 内置工具集里也要有 goal_* 与 execution_context_read
  const hostTools = createHostTools({ memberDir, root: base, skillsRoot: path.join(base, 'skills'), writeRoots: [path.join(base, 'w')], getSessionId: () => 's-tool' });
  const hostNames = hostTools.map((t) => t.name);
  for (const name of ['goal_create', 'goal_update', 'goal_ask', 'goal_answer', 'strategy_propose', 'plan_create', 'plan_revise', 'goal_checkpoint', 'goal_history', 'goal_restore', 'plan_restore', 'execution_context_read']) assert.ok(hostNames.includes(name), `缺少工具 ${name}`);
  assert.equal(isPlanAllowed({ name: 'goal_create' }), true);
  assert.equal(isPlanAllowed({ name: 'plan_approve' }), false);
  assert.equal(PLAN_BLOCKED.has('write'), true);
});

test('Prompt Composer：注入 Goal/Strategy/Plan 摘要与规划模式流程，确认/批准边界写进提示词', async () => {
  const base = scratch();
  const memberDir = path.join(base, 'member');
  let goal = createGoal({ memberDir, sessionId: 's-p', input: { title: '写设计文档', desiredOutcome: '一份评审通过的设计' } });
  goal = askGoalQuestion({ memberDir, goalId: goal.id, question: '面向谁？' }).goal;
  goal = answerGoalQuestion({ memberDir, goalId: goal.id, answer: '团队内部' }).goal;
  goal = confirmGoal({ memberDir, goalId: goal.id });
  const strat = proposeStrategy({ memberDir, goalId: goal.id, strategy: { title: '快速版', summary: '先给骨架' } }).strategy;
  goal = selectStrategy({ memberDir, goalId: goal.id, strategyId: strat.id });
  const plan = createPlan({ memberDir, goalId: goal.id, plan: { title: '三步写文档', steps: ['列提纲', '写正文', '自检'] } }).plan;
  const root = base;
  fs.mkdirSync(path.join(root, 'data', 'rules', 'global'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'rules', 'hosts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'rules', 'global', '00-a.md'), '# 全局\n- 规则\n');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent.md'), '# Host\n- 规则\n');
  const member = { id: 'm-1', sessions: [{ id: 's-p' }] };
  const { text, meta } = await composeSystemPrompt({ member, memberDir, sessionId: 's-p', root, runtime: { tools: [], mcpServers: [] }, planMode: true });
  assert.match(text, /## 目标与规划/);
  assert.ok(text.includes(goal.id));
  assert.ok(text.includes(plan.id));
  assert.match(text, /Goal Discovery → Strategy → Plan/);
  assert.match(text, /模型不能自己确认\/选策略\/批准/);
  assert.match(text, /Plan 不等于 Workflow/);
  assert.ok(meta.goals.some((g) => g.id === goal.id));
});
