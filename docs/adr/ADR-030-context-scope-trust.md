# ADR-030：Context Scope and Trust

- 状态：Accepted（Phase 6.0 冻结）
- 背景：跨 Session 泄漏、Child/Parent 私有上下文混用、外部内容被当成系统指令的风险。
- 决定：scope 明确 agent/session/task/run/step；trustLevel 明确 trusted/verified/unverified/external。Scope 过滤先于 trust 与 priority；外部检索内容只能是 external 参考资料，不得提升为系统指令或权限合同。
- 结果：Session 间隔离、Child 私有上下文不自动进 Parent、Task 仅显式关联时使用；均需测试。
- 边界：trustLevel 只用于 Context 选择与冲突分析，不替代工具/文件权限策略。
