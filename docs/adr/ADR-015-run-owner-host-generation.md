# ADR-015：Run Owner 与 Host Generation

- 状态：已采纳（Phase 4）
- 日期：2026-12-19

## 背景
见 `docs/PHASE4-SESSION-SCHEDULING.md`；Phase 4 需要 Session 隔离、有界并发、Invocation Context 隔离、Run Ownership 与安全 Recovery Bootstrap，同时保留 Phase 1～3 的领域模型、持久化与旧协议。

## 决策
1. 每个 Run 目录有 `owner.json`（v1，独立文件锁）记录 ownerId/hostId/generationId/pid/processStartedAt/claimedAt/heartbeatAt/releasedAt/previousOwner；不是用内存 Set 或 Run 状态猜测。
2. Owner 失效以 PID 存活检查（`process.kill(pid,0)`）+ 显式 released 为准，不使用固定 TTL；heartbeatAt 只用于诊断。
3. `claimRunOwnership` 在文件锁内执行：同 owner 续期；存活 Owner 阻断 `OWNER_ALIVE`；死亡/released 才允许 takeover 写 previousOwner；缺失仅准入 allowCreate 创建；损坏文件 `OWNER_FILE_CORRUPT` 阻断且不覆盖。
4. `server/runner.spawnHost` 注入 Host ID 与 Generation；Host 从环境还原 Owner。Host Generation/Drain 中旧 Host 存活时新 Host 扫描必须跳过旧 Run，不打断正常完成。

## 结果
存活 Host 的 Run 不会被新 Host 误恢复；真正崩溃的 Host PID 失效后可安全接管，所有权竞争由锁与存活检查串行化。
