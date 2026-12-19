# ADR-010：Tool Journal 与 Run Event Store 协调及副作用确定性分类

- 状态：已采纳（Phase 3）
- 日期：2026-12-19

## 背景
外部副作用的“已派发/结果未知”不能靠普通异常或内存状态判断；Tool Journal 是派发/结果持久化的安全证据，Run Event Log 是可见生命周期事实。两者更新顺序决定崩溃后是否可能重复派发或丢结果。

## 决策
1. 派发前：ActionProposed 事件 → Tool Journal prepared → Step started/Action dispatch_started 事件 → Tool Journal dispatching → Tool Journal dispatched/Action dispatced 事件 → 调用工具。
2. 结果：Tool Journal result_received（含完整脱敏 resultMessage 与 Observation 快照）→ Observation 事件 → Session History 幂等追加（按 providerCallId 去重）→ Action 终态 → Tool Journal result_persisted → ActionResultPersisted 事件 → Legacy tool_result。
3. 确定性分类：只读合同工具异常或明确无副作用证据 → failed_confirmed；Abort/副作用工具普通异常/无法确认 → outcome_unknown；预派发校验/权限/取消 → not_dispatched。`outcome_unknown` 绝不自动重派发。
4. 恢复规则：prepared/not_dispatched 保守关闭并保留原 Action ID/providerCallId；result_received 幂等补历史并升 result_persisted；result_persisted 只校验；dispatching/dispatched/cancel_requested/outcome_unknown 保留 Journal 证据并进入 Run waiting(outcome_reconciliation)。
5. 恢复执行使用新的 Tool Journal 文件键，保留崩溃前 tool 日志；旧 Tool Journal 字段兼容，新增 actionId/observationId/actionState 等可选字段。

## 结果
每个崩溃窗口都有明确恢复解释且不重复外部副作用/历史；代价是事件与文件写入增多，且 prepared 崩溃后不会自动派发原调用（由后续新调用承担）。
