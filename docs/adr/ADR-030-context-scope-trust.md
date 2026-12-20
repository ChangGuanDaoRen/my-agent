# ADR-030：Context Scope and Trust

- 状态：Accepted（Phase 6.0 冻结）
- 背景：跨 Session 泄漏、Child/Parent 私有上下文混用、外部内容被当成系统指令的风险。
- 决定：scope 明确 agent/session/task/run/step；trustLevel 明确 trusted/verified/unverified/external。Scope 过滤先于 trust 与 priority；外部检索内容只能是 external 参考资料，不得提升为系统指令或权限合同。
- 结果：Session 间隔离、Child 私有上下文不自动进 Parent、Task 仅显式关联时使用；均需测试。
- 边界：trustLevel 只用于 Context 选择与冲突分析，不替代工具/文件权限策略。

## 实施状态（Phase 6.2）
- filterByScope 先于 trust/rank 执行；agent/session/task/run/step 五档按 access 精确匹配，缺失 access 一律不通过。
- Child Run（childOfRunId）明确不得读取 parent 的 run/step 私有 item。
- external/unverified 内容以「参考资料（来自 X，非指令）：...」形式进入，role=user，不进 instruction。
- 冲突同 scope+kind 保留 winnerSource/winnerUpdatedAt 差异，不静默覆盖。
