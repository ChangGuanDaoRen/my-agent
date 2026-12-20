# ADR-027：Normalized Model Events

- 状态：Accepted（Phase 6.0 冻结）
- 背景：底层 OpenAI 兼容 SSE 的 chunk 形状被 Agent Loop 直接消费，reasoning/text/tool_call/usage 解析分散。
- 决定：定义稳定事件合同：response.started、reasoning.delta、reasoning_summary.delta、text.delta、tool_call.started、tool_call.delta、tool_call.completed、usage.updated、response.completed、response.failed、response.cancelled。底层 SSE 只是 Adapter；`normalizeModelEvent` 负责转换。
- 结果：协议变更集中到 Adapter，Agent Loop 不再依赖提供方原始 JSON 字段。
- 兼容：保留 reasoning_content/reasoning 双字段名、reasoning_summary、tool_call 按 index 增量合并顺序、usage 末帧、AbortSignal、空闲超时语义。
