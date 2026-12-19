# ADR-012：Session Actor 与 FIFO 语义

- 状态：已采纳（Phase 4）
- 日期：2026-12-19

## 背景
见 `docs/PHASE4-SESSION-SCHEDULING.md`；Phase 4 需要 Session 隔离、有界并发、Invocation Context 隔离、Run Ownership 与安全 Recovery Bootstrap，同时保留 Phase 1～3 的领域模型、持久化与旧协议。

## 决策
1. 一个 Session 对应一个 SessionActor；Actor 不是委员身份，也不新增角色。
2. 同一 Session 严格 FIFO：请求准入占位以 `ready:false` 入队，队首未就绪不越队；同时最多一个活跃主 Run。
3. Actor 自己持有当前 Run 的 AbortController；取消排队项立即从 mailbox 移除并触发回调；取消 active 只 abort 自己；Actor 内部捕获执行错误不影响其他 Actor，并继续后续请求。
4. 取消排队请求不启动模型/工具；若 Run 已准入则持久化 `run/cancelled`。

## 结果
Session 内可预测串行、Session 间隔离；所有请求在 Host 内仍是同一进程体系，不引入微服务或线程池。
