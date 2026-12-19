# ADR-008：Runtime 事件与旧面板/历史消费者兼容

- 状态：已采纳（Phase 2）
- 日期：2026-12-19

## 背景
现有面板、SSE 回放、trace、stats、narrator 与 Turn Journal 依赖旧 NDJSON 事件字段：`callId` 用于 `tool_pending/tool_call/tool_result` 配对，`step` 数字用于显示模型步，`runId`/`stepId` 被读取为展示/诊断字段。Phase 2 必须让真实执行路径使用规范领域 ID，又不能破坏旧消费者或旧事件文件。

## 决策
1. 新增 `kernel/runtime/legacy-event-adapter.mjs`（非 Event Store，不落盘）：纯映射 Runtime 事件到旧协议；保留旧事件类型与字段，附加新领域字段（`actionId`/`observationId`/`providerCallId`/`modelStepId`）。
2. 旧 `callId` 语义保持为模型/工具调用 ID（`providerCallId`）。Adapter 只从 `providerCallId` 或已有旧 `callId` 派生 `callId`；绝不从 `actionId` 回填；没有 provider ID 时旧 `callId` 为 `null`。`providerCallId` 独立保留。
3. `runId` 从旧每模型步 `run-<step>-<seq>` 改为 Turn 内统一规范 `run-<uuid>`；旧消费者只依赖非空/`run-` 前缀，仍兼容。`stepId` 使用规范 `step-<uuid>`（模型生成与 Action 执行 Step 各自独立），旧 UI 需要的模型步数字继续以 `step` 字段透传。工具事件增加 `modelStepId` 以保持对所属模型生成的追溯；`actionId` 绑定 Action 与对应 Action Execution Step。
4. 事件仍通过 `server/turn-events.mjs` 的现有 v1 信封（`v=1/seq/timestamp/...`）封装与持久化；不修改 v1 写入/回放流程，不改写旧 `events/<sid>.jsonl`，不创建 Event Store。
5. 旧事件回读、统计与 trace 继续使用旧字段；Phase 1 `fromLegacyEventEnvelope` 可将含新扩展字段的旧信封映射为 Domain Event（`actionId/providerCallId` 保持独立）。

## 结果
- 真实执行路径使用 Phase 1 规范 ID，同时现有 UI/API/统计/Turn Journal 无需迁移即可工作。
- 明确语义变化仅为 `runId` 作用域从每模型步改为每 Turn；通过合同、Adapter 与回归测试记录，旧历史文件仍按原字段读取。
