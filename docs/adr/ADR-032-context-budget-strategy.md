# ADR-032：Context Budget Strategy

- 状态：Accepted（Phase 6.0 冻结）
- 背景：本地 Token 估算常被误认为真实计数；预算不足时需要可解释的降级。
- 决定：保留 `budget.mjs` 门禁并扩展：区分本地估算（TOKEN_SOURCE_ESTIMATE）、模型真实 usage（TOKEN_SOURCE_USAGE）、未知 usage；预算分解覆盖 System、History、Input、Attachments、Tools、Output Reserve、安全余量。预算不足按 compressionPolicy/retention 降级、引用或排除可丢弃 Item，关键上下文不可破坏，超限时阻止请求而非静默发送。
- 结果：预算决策可解释（哪些 Item 占额、哪些被排除、为什么压缩）。
- 边界：不引入第三方 Tokenizer；估算不伪装成精确值。
