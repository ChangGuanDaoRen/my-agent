# ADR-023：Child Run 独立上下文与有界调度

- 状态：已采纳（Phase 5）
- 日期：2026-12-20
- 背景与合同细节：见 `docs/PHASE5-INTERRUPTION-APPROVAL-CHILD-RUNS.md`

## 决策
1. Child Run 复用现有 Run 领域对象，`kind='child'`，带 parentRunId/parentStepId/childRequestId；不创建新委员身份、不创建新成员目录。
2. 每个 Child Run 有独立 Run ID、Owner、Event Log、Checkpoint、RunContext、Tool Journal、Observation 和独立子 Session ID（真实合法 Session ID + 独立 SessionActor），不复制父 Session 历史/整个上下文，只接收 ChildRunRequest 显式提供的 objective/input/contextRefs/allowedCapabilities。
3. ChildRunManager 持久化 ChildRunRequest，父 Run 创建子任务后进入 `waiting/child_run` 并释放主执行槽位；子 Run 经独立 Actor 进入 Phase 4 Scheduler，受 `maxConcurrentSessions` 总容量约束，不新建无界并发池。
4. Child Run 不共享父 AbortController/Step/Action/Checkpoint/emitter/动态上下文；父/子通过持久化引用与统一 Resume 恢复，子结果写入 ChildResult 并产生 `child/result_recorded` 事件，由 Parent Coordinator 转换为 Observation，ChildRunManager 不直接改父 Step/Action/历史或调用父 Loop。
5. 默认不创建 Child Run；只有 Parent Agent 明确 ChildRunRequest 并通过 Runtime 校验（目标/能力白名单/父状态 running/step 关联）才创建。

## 结果
可选委派、父子执行隔离且仍受统一调度容量与持久化约束。
