# Goal Discovery：Goal / Strategy / Plan / Workflow

## 数据模型

存于 `<memberDir>/goals/<goalId>.json`（原子写、跨进程锁，历史 Revision 在文件内保留，不删除旧版本）：

```json
{
  "id": "g-...",
  "sessionId": "s-...",
  "title": "目标标题",
  "problem": "需要解决的问题",
  "desiredOutcome": "预期结果",
  "scope": [],
  "constraints": [],
  "acceptanceCriteria": [],
  "unknowns": [],
  "risks": [],
  "priority": "normal",
  "status": "draft | clarifying | goal_confirmed | strategy_selected | planned | approved | in_progress | done | cancelled",
  "revision": 1,
  "revisions": [{ "revision": 1, "at": "...", "reason": "create", "snapshot": {} }],
  "goalConfirmed": false,
  "confirmedAt": null,
  "selectedStrategyId": null,
  "strategies": [{ "id": "st-...", "title": "...", "summary": "...", "pros": [], "cons": [], "dependencies": [], "risks": [], "recommended": false, "status": "proposed" }],
  "plans": [{
    "id": "p-...", "revision": 1, "goalRevision": 1, "strategyId": "st-...",
    "title": "...", "steps": [{ "id": "step-1", "title": "...", "description": "...", "acceptance": "..." }],
    "status": "proposed | approved | rejected | stale | in_progress | done | failed",
    "approved": false, "approval": null, "stale": false,
    "executionStatus": "not_started | in_progress | succeeded | failed | blocked",
    "checkpoints": [], "revisions": []
  }],
  "clarification": { "questions": [{ "id": "q-...", "question": "...", "why": "...", "answer": "" }] }
}
```

## 流程与强制边界

1. 模型用 `goal_create` / `goal_update` 固化目标；有实质歧义时用 `goal_ask` **一次只问一个**问题，收到回答后 `goal_answer`，必要时再 `goal_update`；信息足够就停止提问。
2. 用户通过 Host API `POST /api/members/:id/goals/:gid/confirm` 确认目标（要求没有未回答的问题）。模型没有确认工具。
3. 模型用 `strategy_propose` 提出可行路径（写清优缺点/依赖/风险）；用户通过 `POST .../strategies/:sid/select` 选定。
4. 模型用 `plan_create` 创建关联当前 `goalRevision + strategyId` 的 Plan（初始 `proposed`）；`plan_revise` 修订会生成新 Plan Revision 并清空旧批准。
5. 用户通过 `POST .../plans/:pid/approve` 批准执行（绑定 `goalRevision + strategyId + planRevision`，`scope: plan_execution`），或 `.../reject` 否决。批准只允许该 Plan 执行，不授予工具/目录/网络权限；具体执行仍受 Host 写根策略（中央委员固定 `C:/central`，特派委员无写根限制）与 agent-toolkit 审批/安全策略约束。
6. 执行中用 `goal_checkpoint` 记录阶段/结果（可带 `execution: { tool, workspace, runId }` 关联 agent-toolkit run）；只有有效批准的 Plan 能记录 checkpoint。
7. 目标或策略变化：旧确认/选择失效，旧 Plan 标 `stale`（保留）；需要重新确认/选策略/修订/批准。执行失败后可 `plan_revise` 重新规划。
8. 恢复：`goal_history` / `plan_restore` / `goal_restore` 基于历史 Revision 生成新 Revision，不覆盖旧历史，也不自动批准。
9. Plan 不等于 Workflow；只有需要确定性多步执行/并行/恢复时才由模型或用户转成 agent-toolkit Workflow，Workflow 执行记录通过 checkpoint 关联回 Goal/Plan。

## 用户 API

| 方法与路径 | 作用 |
|---|---|
| `GET /api/members/:id/goals?sessionId=&all=1` | 列出 Goal |
| `POST /api/members/:id/goals` | 创建 Goal（body 可带 `sessionId` 与 Goal 字段） |
| `GET /api/members/:id/goals/:gid` | 读取完整 Goal |
| `POST /api/members/:id/goals/:gid/confirm` | 用户确认目标（`{note?}`） |
| `POST /api/members/:id/goals/:gid/strategies/:sid/select` | 用户选定 Strategy |
| `POST /api/members/:id/goals/:gid/plans/:pid/approve` | 用户批准执行具体 Plan（`{note?}`） |
| `POST /api/members/:id/goals/:gid/plans/:pid/reject` | 用户否决 Plan（`{reason?}`） |
| `POST /api/members/:id/goals/:gid/plans/:pid/checkpoint` | 记录 checkpoint |
| `POST /api/members/:id/goals/:gid/restore` | 恢复 Goal 历史 Revision（`{revision}`） |
| `POST /api/members/:id/goals/:gid/plans/:pid/restore` | 恢复 Plan 历史 Revision（`{revision}`） |

模型侧只提供 `goal_list/get/create/update/ask/answer/history/restore`、`strategy_propose`、`plan_create/revise/restore`、`goal_checkpoint`；不提供 confirm/select/approve。
