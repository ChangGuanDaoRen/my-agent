# ADR-004：Event Envelope 与 Schema 版本演进

- 状态：已采纳（Phase 1）
- 日期：2026-12-19

## 背景
`server/turn-events.mjs` 已经产生并持久化版本化事件信封 v1（`v/eventId/seq/memberId/sessionId/turnId/runId/callId/stepId/timestamp/type/status/usage`）。后续 Runtime 需要独立 Domain Event 字段，但必须保持旧事件可读、可回放，不能在本阶段替换现有写入流程。

## 决策
1. 旧信封保持 `v: 1`；`validateLegacyEventEnvelope` 校验必需字段并保留未知扩展字段，不写盘、不重写旧 JSONL。
2. Domain Event 使用独立字段：`eventId`、`schemaVersion`（当前 1）、`sequence`、`occurredAt`、`type`、`memberId`、`sessionId`、可选 `turnId/taskId/runId/stepId/actionId/observationId/providerCallId/correlationId/causationId`、`payload`。
3. 映射关系（`kernel/domain/events.mjs`）：
   - `seq → sequence`、`timestamp → occurredAt`、`eventId → eventId`。
   - 旧 `callId → providerCallId`，绝不映射成 `actionId`；反向 `toLegacyEventEnvelope` 只从 `providerCallId` 还原 `callId`，无则 `callId: null`。
   - 旧 `status`/`usage` 及其他非信封字段进入 `payload`（未知扩展不丢）；反向映射尽量还原旧信封。
   - `v` 与 `schemaVersion` 是不同的版本概念：不得把 Domain schemaVersion 写进旧 `v`，也不得把旧 `eventId/callId` 语义混同。
4. 演进策略：向后兼容优先增加可选字段/payload 键；未知扩展在解析后保留；破坏性变化必须增加 schemaVersion 并提供显式迁移/双读方案；本阶段不双写、不替换 Event Store。

## 结果
- 当前事件写入流程完全不变；新领域模型可通过纯映射读取旧事件。
- 后续 Event-driven Execution 可按 Domain Event 实现新账本，同时保留 v1 回放兼容。
- 约束：本阶段没有实现新的 Event Store、订阅或旧事件数据迁移。
