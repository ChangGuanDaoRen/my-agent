# ADR-035：Trace / Event Store Boundary

- 状态：Accepted（Phase 6.0 冻结）
- 背景：需要明确 Event Store 与 Trace 的职责，避免 Trace 变成竞争的事件日志。
- 决定：Run Event Log 是"发生了什么"的唯一事实源；Checkpoint 是"如何恢复"；Session History 是对话事实；Conversation/Context Projection 是视图；Trace 是只读诊断投影；Evaluation 是质量评估。Trace 由 Event Log（+Model Client/Context Projection 元数据）构建，只读，不改 Run 状态。
- 回放语义严格区分：Event Replay（重建状态）、Deterministic Replay（确定性部分）、Model Re-execution（不保证相同）、External Action Re-execution（受副作用约束，outcome_unknown 不自动重派发）。
- 兼容：旧 Turn Events/UI 协议保持，逐步成为兼容投影。

## 实施状态（Phase 6.3）
- buildUnifiedTrace 只读 Event Log 事件数组构建，不发请求、不写状态、不改 Run；Trace 仍是诊断投影。
- 依赖 Phase 6.2 新增的 `context/projection`、`model/generation` 两类事件获取 Projection/requestId 关联；这两类事件表达的是真实发生的模型请求与上下文选择，不是为 Trace 人为制造的数据。
- 不持久化每个 token delta，只关联 requestId/projectionId/usage 计数。
