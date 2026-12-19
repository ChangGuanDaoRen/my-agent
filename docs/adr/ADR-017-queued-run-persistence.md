# ADR-017：Queued Run 持久化与恢复重排

- 状态：已采纳（Phase 4）
- 日期：2026-12-19

## 背景
见 `docs/PHASE4-SESSION-SCHEDULING.md`；Phase 4 需要 Session 隔离、有界并发、Invocation Context 隔离、Run Ownership 与安全 Recovery Bootstrap，同时保留 Phase 1～3 的领域模型、持久化与旧协议。

## 决策
1. 请求准入 Scheduler 前即 `admitRun`：先 claim Owner（allowCreate），写 `run/created`（含 request 与 owner 快照）再写 `run/queued`；请求内容、模式、附件引用、clientRequestId、submissionId、admittedAt/admissionOrder 均持久化。
2. 调度启动时 Coordinator 接受 `admittedRun`（已有 projection/runId/turnId），只做 `queued→running` 写 `run/started`，不创建第二个 Run。
3. 取消排队写 `run/cancelled` 并释放 Owner；setup 失败写 `run/failed`；未开始请求不得触发模型/工具。
4. 不新增 Domain Event 类型；payload 扩展字段保持向后兼容。

## 结果
内存队列崩溃不丢已接收请求；queued Run 重启后保留原 Run ID 与 FIFO 顺序，并计入 Recovery Bootstrap。
