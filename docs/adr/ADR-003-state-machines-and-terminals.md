# ADR-003：状态机与终态语义

- 状态：已采纳（Phase 1）
- 日期：2026-12-19

## 背景
旧实现中 Turn Journal 状态、Tool Journal 状态和 UI 阶段字符串分布在不同模块；之前也没有统一的 Run/Task 状态机。后续可恢复 Runtime 需要明确等待原因、取消边界和 `outcome_unknown` 的不可自动重试语义。

## 决策
在 `kernel/domain/states.mjs` 集中定义 Run/Step/Action/Task 的状态枚举、转移表与纯函数 `canTransition*` / `assertTransition*` / `transition*`：

- Run：`created → queued → running ↔ waiting`，支持 `interrupted` 恢复（必须显式 `{ resume: true }`）、`cancelling → cancelled`；等待原因独立为 `waitingReason`，只允许在 `waiting` 状态出现；终态 `completed/failed/cancelled` 无出边。
- Step：`pending/running/waiting/completed/failed/cancelled/skipped`；终态不回运行态。
- Action：`proposed → awaiting_approval/authorized → dispatching → dispatched → succeeded/failed_confirmed/outcome_unknown`；`outcome_unknown` 是冻结待核实状态，离开它必须显式 `{ verified: true }`，且禁止转到 `dispatching/dispatched/authorized/awaiting_approval/proposed`，因此不会自动重新派发。
- Task：`planned/active/blocked/completed/failed/cancelled/archived`；执行终态只允许归档，`archived` 吸收态。

约束：
- 转换函数不修改输入对象；非法状态/转移抛 `DomainError` 并带稳定 `code`；未知状态不静默归一化。
- 时间字段由转换函数按规则更新：Run 的 `startedAt/finishedAt`、清 `waitingReason`；Step 的 `startedAt/finishedAt`；Action 的 `startedAt/dispatchedAt/finishedAt`；Task 的 `updatedAt`。
- `Turn Journal` 的 `running/completed/failed/cancelled/interrupted` 保持 Turn 语义，不直接映射为 Run 状态。
- 旧 Tool Journal 状态由 `mapLegacyToolState` 显式映射，未知旧状态报错。

## 结果
- 状态边界可单元测试，并在后续 Run Coordinator 中复用。
- `outcome_unknown` 的恢复只能基于人工核实后的显式确认；本阶段不修改现有恢复屏障实现。
- 约束：未来增加状态必须更新转移表、合同文档与测试，不得在调用方另建私有枚举。
