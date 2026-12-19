# ADR-018：Stop / Steering / Follow-up 路由

- 状态：已采纳（Phase 4）
- 日期：2026-12-19

## 背景
见 `docs/PHASE4-SESSION-SCHEDULING.md`；Phase 4 需要 Session 隔离、有界并发、Invocation Context 隔离、Run Ownership 与安全 Recovery Bootstrap，同时保留 Phase 1～3 的领域模型、持久化与旧协议。

## 决策
1. Host stdin 的 `action:'stop'` 不走请求 FIFO：按 `id` 查找活跃/排队项，或按 `sessionId` 只路由目标 Actor；不同 Session 不匹配返回 none。
2. 取消排队项从 mailbox 立即移除；提交第 1 次 active abort 只影响该 Session；取消回调在 Run 持久化取消/释放后发送 stopped final 与 turn_done；未启动请求不调用模型/工具。
3. Steering/Follow-up 仍使用每 Session `queueFileOf(memberDir, sessionId)`；Coordinator 按当前 Run/Session 在回合边界消费；不同 Session 的队列文件互不可见；保留 steer_applied/followup_started 事件字段。
4. Host 输出以新增外层 `requestId` 路由请求，保留 payload 旧 `id`（followup 队列项 id）；runner 使用 `event.requestId ?? event.id`。

## 结果
旧停止/追加/后续协议兼容，Session 隔离正确，`followup_started` 等旧字段不丢且能被正确路由。
