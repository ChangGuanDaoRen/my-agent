# ADR-024：Child Run 聚合、取消与崩溃恢复

- 状态：已采纳（Phase 5）
- 日期：2026-12-20
- 背景与合同细节：见 `docs/PHASE5-INTERRUPTION-APPROVAL-CHILD-RUNS.md`

## 决策
1. ChildRunRequest 支持多个（模型反复提出或一个等待点多个子请求）；父 Run 等待全部/所需子结果后统一恢复。第一版先完整实现单 Child，再扩展多 Child 并行与聚合。
2. Parent 取消默认向活跃 Child Run 传播取消；单个 Child 取消不自动取消兄弟；Child 失败默认交付失败 WorkerResult/ChildResult，由 Parent 决定下一步。
3. 迟到结果：Child 完成而 Parent 未处于对应 waiting 或仍取消/终态时，ChildResult 仍持久化；Parent waiting 时按 requestId 幂等聚合，不重复写 Observation；Parent 终态不复活。
4. Parent/Child 崩溃：各自 Owner/Event Log/Checkpoint 独立恢复；ChildRunManager 扫描未完成 ChildRunRequest/Result，恢复可恢复 Child、重新调度未开始 Child，旧结果幂等补回；未知副作用沿用 Tool Journal 语义阻断。
5. 重复 ChildRunRequest：同 requestId 幂等返回已有 Request/运行中状态/Result，不重复创建 Child Run；请求内容冲突拒绝。

## 结果
父子结果聚合、取消传播、崩溃恢复与副作用安全有确定语义。
