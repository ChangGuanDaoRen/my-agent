# ADR-034：Trace Span Contract

- 状态：Accepted（Phase 6.0 冻结）
- 背景：`server/trace.mjs` 已有 Span，但缺 traceId/spanId/parentSpanId，且无 Model Generation/Context Projection Span。
- 决定：统一 Span：traceId、spanId、parentSpanId、name、kind、startTime、endTime、status、attributes、links；业务字段 runId/stepId/actionId/observationId/approvalId/childRunId/modelGenerationId/contextProjectionId 按需。kind 覆盖 run/model_generation/context_projection/action/policy_evaluation/approval/observation/interruption/resume/child_run。父子 Run 跨 Run 关联通过 links/parentSpanId。
- 结果：Trace 可从最终回答追溯到 Run/Step/Generation/Context/Action/Approval/Observation/ChildRun/Artifact。
- 边界：Trace 不含密钥、凭据、完整模型正文；不成为第二事实源。
