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

## Batch 1 加固（fail-closed，2026-12-20）
- **变更**：Scope 身份绑定成为 Item 必填合同。SCOPE_IDENTITY_KEYS 定义每 scope 必需身份（agent→agentId；session→sessionId；task→taskId；run→runId；step→runId+stepId）。createContextItem 缺绑定抛 CONTEXT_ITEM_SCOPE_UNBOUND，不再 fail-open。
- filterByScope 改为 fail-closed：Item 缺绑定一律 omitted（reason=scope_unbound）；agent scope 必须有 access.agentId 且一致，不再允许无绑定 agent Item 跨 Agent 使用。
- fromSourceResult 显式接收 invocation，为外部 Item 绑定当前 session/task/run/step 身份；外部内容仍固定 external/reference，不扩大可见范围。Run Coordinator 把 invocation（含 agentId/sessionId/taskId/runId）传入 collectFromSources。
- 证据：tests/phase6-context-scope-hardening.test.mjs（10 项，含 2 项真实 Run 集成）；探针确认无绑定 session/agent 被拒、跨 Session 隔离。未放宽任何既有断言。
