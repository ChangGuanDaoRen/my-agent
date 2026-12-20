# ADR-032：Context Budget Strategy

- 状态：Accepted（Phase 6.0 冻结）
- 背景：本地 Token 估算常被误认为真实计数；预算不足时需要可解释的降级。
- 决定：保留 `budget.mjs` 门禁并扩展：区分本地估算（TOKEN_SOURCE_ESTIMATE）、模型真实 usage（TOKEN_SOURCE_USAGE）、未知 usage；预算分解覆盖 System、History、Input、Attachments、Tools、Output Reserve、安全余量。预算不足按 compressionPolicy/retention 降级、引用或排除可丢弃 Item，关键上下文不可破坏，超限时阻止请求而非静默发送。
- 结果：预算决策可解释（哪些 Item 占额、哪些被排除、为什么压缩）。
- 边界：不引入第三方 Tokenizer；估算不伪装成精确值。

## 实施状态（Phase 6.2）
- 两层预算职责明确：Context Engine 的 allocateBudget 只负责「选择层」分配（默认窗口 25% 给检索 item），droppable/summarizable 超限记 omitted reason，retain 超限记 overBudget 交上层；最终请求门禁仍是 run-coordinator 的 evaluateRequestBudget（不建第二套门禁）。
- 估算统一走 tokens.mjs（TOKEN_SOURCE_ESTIMATE），真实 usage 仍单列；预算分解记入 Projection.budgetBreakdown。

## Batch 6 统一口径（D1，2026-12-20）
- 新增 `kernel/context/budget.mjs:selectionBudgetFor({llm,messages,tools,ratio=0.25,fallbackTokens=2000})`：Context Engine 选择层预算 = min(窗口×0.25, `evaluateRequestBudget` 估算的剩余额度)。两者用同一把尺（均 TOKEN_SOURCE_ESTIMATE、同一 compactBudget 窗口）。
- run-coordinator 改用该函数；`context/projection` 事件新增 `selectionMaxTokens` 与 `selectionBudgetBasis`（window_ratio / remaining / no_window_fallback）供审计。
- 语义：选择层不得把请求推向超限；最终仍由 `evaluateRequestBudget` 门禁阻断或压缩，不建第二套门禁。
