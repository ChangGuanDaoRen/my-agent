# ADR-022：统一 Resume Coordinator 与幂等恢复

- 状态：已采纳（Phase 5）
- 日期：2026-12-20
- 背景与合同细节：见 `docs/PHASE5-INTERRUPTION-APPROVAL-CHILD-RUNS.md`

## 决策
1. 所有恢复入口（API/UI/ApprovalManager/ChildRunManager/Recovery）必须通过 `resume-coordinator` 解决 Interruption 并持久化 ResumeRequest，再进入 Host Scheduler/SessionActor，不直接调用 Agent Loop。
2. Resume 流程：加载 Run → 验证 waiting → 验证 Interruption 关联与未解决 → 校验幂等键 → 验证 resolution → 原子持久化 resolved + ResumeRequest + 事件 → 调度 Resume → 加载 Checkpoint/Reassemble → 重新校验权限 → 原 Run ID 恢复 Coordinator。
3. 幂等键在 Run 内唯一：重复请求返回同一 ResumeRequest/结果，不重复调度；同一键不同 resolution 报冲突。终态 Run 拒绝恢复且写 `run/resume_rejected`（不复活）。
4. 崩溃窗口：决策/解决已落盘但调度前崩溃，Host/Recovery 扫描 ResumeRequest `pending` 与 waiting Run，重新走统一调度；已在执行中崩溃按 Phase 3 recoverRun + 原 Interruption/Resume 状态处理，`outcome_unknown` 继续阻断。
5. 等待中的 Run 不持有活跃 Owner 长时间占用：resume 调度时由 Host admission/owner 接管（owner 仍遵守 Phase 4 存活判断）。

## 结果
所有等待恢复路径单入口、可幂等、可崩溃恢复；无法通过 API 绕过权限或重复派发副作用。
