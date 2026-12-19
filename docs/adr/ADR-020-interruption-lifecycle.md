# ADR-020：Interruption 持久等待生命周期

- 状态：已采纳（Phase 5）
- 日期：2026-12-20
- 背景与合同细节：见 `docs/PHASE5-INTERRUPTION-APPROVAL-CHILD-RUNS.md`

## 决策
1. 等待对象 Interruption 使用独立领域对象与 Run 目录下原子 JSON 文件，同时以 `interruption/created|resolved|cancelled` 事件进入 Run Event Log；文件先写、事件后写、再写 `run/waiting`，避免等待对象丢失。
2. status 只有 `pending/resolved/cancelled`，`pending → resolved|cancelled` 为合法转换；终态不可复活。Run 终态后任何旧等待对象的 resolve/cancel 一律拒绝。
3. Run 只能在 `running` 进入等待；等待期间释放 Scheduler 槽位，不占用 Actor active。`waitingReason` 与 Interruption.kind 一一映射。
4. 等待对象必须经统一 Resume 路径解决；等待 Promise 永远不是权威状态；Host 崩溃后从 Run Event Log + 等待文件重建。
5. `outcome_reconciliation` 不能自动解除或重派发；通用恢复不得把它当作普通等待恢复。

## 结果
waiting 从单纯状态变为可审计、可恢复、可重放的生命周期；旧 Run 事件/Projection 兼容扩展。
