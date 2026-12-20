# ADR-034：Trace Span Contract

- 状态：Accepted（Phase 6.0 冻结）
- 背景：`server/trace.mjs` 已有 Span，但缺 traceId/spanId/parentSpanId，且无 Model Generation/Context Projection Span。
- 决定：统一 Span：traceId、spanId、parentSpanId、name、kind、startTime、endTime、status、attributes、links；业务字段 runId/stepId/actionId/observationId/approvalId/childRunId/modelGenerationId/contextProjectionId 按需。kind 覆盖 run/model_generation/context_projection/action/policy_evaluation/approval/observation/interruption/resume/child_run。父子 Run 跨 Run 关联通过 links/parentSpanId。
- 结果：Trace 可从最终回答追溯到 Run/Step/Generation/Context/Action/Approval/Observation/ChildRun/Artifact。
- 边界：Trace 不含密钥、凭据、完整模型正文；不成为第二事实源。

## 实施状态（Phase 6.3）
- `server/trace.mjs` 新增 buildUnifiedTrace：traceId=runId，rootSpanId 与所有 spanId 由 kind+业务键 sha256 稳定生成，可重建。
- Span 含全部合同字段；业务关联字段 runId/stepId/actionId/observationId/approvalId/childRunId/modelRequestId/contextProjectionId 按事件类型填入。
- kind 覆盖 run/step/model_generation/context_projection/action/approval/observation/interruption/resume/child_run；step 用通用 kind='step' 并以 stepKind 保留原类型。
- 父子：context_projection/model_generation 挂对应 step；approval/observation 挂 action；child_run 通过 links 关联 parent，不靠时间推断。
- 白名单 attributes + usage 计数，脱敏测试覆盖；无终态 span 记入 incomplete，不伪装 completed。
- 旧 buildRunSpans/Timeline/Tree 与 API 字段保留，新增 unifiedTrace 字段（向后兼容）。

## Batch 7 / D4 补齐（2026-12-20）
- 新增 `policy_evaluation` span：
  - approval/requested → effect=require_approval，带 policyVersion/actionFingerprint，与 approval span links 互链。
  - observation/recorded（execution_error 文本以 TOOL_POLICY_DENIED / APPROVAL_INVALID 等开头）→ effect=deny / policyCode=\<拒绝码\>。
- Approval ↔ Interruption：interruption/created（payload.approvalId）与对应 approval span 双向 links。
- 仍为只读投影（Event Log 是唯一事实来源）；model_generation↔context_projection、action↔observation 关联已在 Phase 6.3 完成。
