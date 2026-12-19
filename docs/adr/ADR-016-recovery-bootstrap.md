# ADR-016：Recovery Bootstrap 启动屏障与周期重判

- 状态：已采纳（Phase 4）
- 日期：2026-12-19

## 背景
见 `docs/PHASE4-SESSION-SCHEDULING.md`；Phase 4 需要 Session 隔离、有界并发、Invocation Context 隔离、Run Ownership 与安全 Recovery Bootstrap，同时保留 Phase 1～3 的领域模型、持久化与旧协议。

## 决策
1. 启动建立 Recovery Bootstrap 屏障（新请求准入 await startupBarrier），失败记录诊断但不永久停服；Serve 模式另设周期重判（750ms，unref）以便首次扫描旧 Host 存活、之后死亡时能重新识别。
2. 扫描严格区分 Run 状态与 Owner 状态：terminal 跳过；alive 跳过；owner missing/invalid 默认跳过并诊断，不调用 recoverAllRuns；queued+dead/released 接管后保持 queued 直接重新入队；running/created/cancelling/interrupted+dead/released 先 claim 再调 Phase 3 recoverRun；waiting 保持阻断。
3. 恢复失败/日志中间损坏只输出诊断并释放当前 Owner，不修改损坏文件；尾部损坏仅失效 Owner 才允许备份修复；存活 Owner 的损坏 Run 不碰。
4. 扫描按原请求 admissionOrder/admittedAt（损坏日志 mtime 兜底）排序，保证同 Session 恢复 FIFO；resumeRun 继续复用 Phase 3 原 Run ID、Checkpoint 校验与恢复语义。

## 结果
Host 崩溃后非终态 Run 可发现且安全恢复；未知副作用不自动重派发；启动恢复是显式、有诊断、可重试的边界。
