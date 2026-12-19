# ADR-025：Phase 4 遗留硬化评估

- 状态：已采纳（Phase 5）
- 日期：2026-12-20
- 背景与合同细节：见 `docs/PHASE5-INTERRUPTION-APPROVAL-CHILD-RUNS.md`

## 决策
1. SessionActor 空闲回收：不直接妨碍 Phase 5；等待 Run 完成后 Actor 不持有 active，后续可加空闲回收，不在本阶段顺手改 Phase 4 调度。
2. Owner PID 身份：Phase 5 继续使用 Phase 4 owner.json 文件锁+PID 存活；processStartedAt 与 OS 进程身份比对、跨重启 PID 复用防护登记后续硬化，不改 Owner schema。
3. 750ms 扫描：Phase 5 新增等待/审批/子任务扫描只针对非终态 Run 目录，不把全量扫描扩大为默认全历史扫描；测试记录耗时。
4. API 同 Session 运行中拒绝语义保留；等待请求结束前 API 继续拒绝同 Session 新消息，等待结束后可继续；恢复通过统一 Resume API/Sub-control，不绕过 Host Scheduler/SessionActor。

## 结果
不因 Phase 4 遗留问题扩大 Phase 5 范围，也不让它们成为正确性负债。
