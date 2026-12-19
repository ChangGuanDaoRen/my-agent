# ADR-021：Approval 绑定指纹与恢复重校验

- 状态：已采纳（Phase 5）
- 日期：2026-12-20
- 背景与合同细节：见 `docs/PHASE5-INTERRUPTION-APPROVAL-CHILD-RUNS.md`

## 决策
1. 审批只针对具体 Action 的一次授权决策，不改变委员四档权限；ApprovalManager 只持久化/校验审批，不直接执行工具；Approval API 不直接调用模型。
2. ActionExecutor 在派发前执行本地 Policy Evaluation：allow/deny/require_approval。需要审批时 Action 置 `awaiting_approval`、Step 进入 waiting、Run 进入 `waiting/approval` 并持久化 Approval 与 Interruption。
3. Approval 绑定 runId/stepId/actionId + `actionFingerprint`（sha256 canonical JSON：runId/stepId/actionId/tool/input/providerCallId）；参数变化/身份变化使审批 invalidated，不能继续生效。
4. 决策幂等：同审批重复相同决策返回原结果；不同决策冲突；拒绝不派发；Run 取消后审批失效；恢复或派发前重新校验当前权限、plan mode、工具策略与指纹；旧审批不能绕过当前权限。
5. 已派发未知副作用（outcome_unknown）不因审批通过恢复为可派发状态；Tool Journal 安全分类保持。
6. agent-toolkit 自己的执行审批继续由 toolkit 负责；my-agent 只用 external_action 映射，不复制其 Approval Runtime。

## 结果
审批通过不等于工具派发；只有重新校验通过后由 ActionExecutor 派发一次。
