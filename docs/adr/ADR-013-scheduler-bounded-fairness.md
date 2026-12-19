# ADR-013：Scheduler 有界并发与公平轮转

- 状态：已采纳（Phase 4）
- 日期：2026-12-19

## 背景
见 `docs/PHASE4-SESSION-SCHEDULING.md`；Phase 4 需要 Session 隔离、有界并发、Invocation Context 隔离、Run Ownership 与安全 Recovery Bootstrap，同时保留 Phase 1～3 的领域模型、持久化与旧协议。

## 决策
1. Scheduler 只负责执行机会与并发槽位：默认 `maxConcurrentSessions=2`，支持 `MY_AGENT_MAX_CONCURRENT_SESSIONS` / createHostService / Scheduler 配置为 1 或更大。
2. 并发槽位是 Session 调度容量，不是 `DEFAULT_MAX_STEPS`、`HOST_TIMEOUT_MS`、工具重复/超时限制；这些保持原值（Infinity/0/既有超时）。
3. 调度采用 SessionActor FIFO + 跨 Actor 环形 Round-Robin（cursor 从上次启动位置之后扫描）；空槽立即 pump；结束释放槽位。
4. 某 Actor 长任务或错误不阻塞其他 Actor；`waitForIdle()` 仅供 Host 优雅排水。

## 结果
持续提交的单 Session 无法饿死其他 Session；有界并发可配置并覆盖 1/2/N 行为。
