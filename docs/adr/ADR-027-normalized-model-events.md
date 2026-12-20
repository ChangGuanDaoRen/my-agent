# ADR-027：Normalized Model Events

- 状态：Accepted（Phase 6.0 冻结）
- 背景：底层 OpenAI 兼容 SSE 的 chunk 形状被 Agent Loop 直接消费，reasoning/text/tool_call/usage 解析分散。
- 决定：定义稳定事件合同：response.started、reasoning.delta、reasoning_summary.delta、text.delta、tool_call.started、tool_call.delta、tool_call.completed、usage.updated、response.completed、response.failed、response.cancelled。底层 SSE 只是 Adapter；`normalizeModelEvent` 负责转换。
- 结果：协议变更集中到 Adapter，Agent Loop 不再依赖提供方原始 JSON 字段。
- 兼容：保留 reasoning_content/reasoning 双字段名、reasoning_summary、tool_call 按 index 增量合并顺序、usage 末帧、AbortSignal、空闲超时语义。

## 实施状态（Phase 6.1）
- 全部事件带 requestId/provider/model/at 关联字段（已归一化事件幂等补字段）。
- tool_call.completed 已实现：底层流正常结束后按累积状态发 completed，携带完整参数；非法 JSON 也发 completed 并保留原始字符串，交上层 parseArgs 处理。异常中断（response.failed/cancelled）不发 completed，未完成的工具调用不会变成 ActionRequest。
- tool call 按 index 识别，增量合并 id/name/arguments；多工具并行不串数据（测试覆盖）。
- generate() 用 createAggregator/accumulateEvent 逐帧聚合，支持 onEvent 回调与 keepEvents=false，避免摘要类调用缓存全量正文。
