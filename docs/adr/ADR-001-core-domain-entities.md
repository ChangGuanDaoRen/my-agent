# ADR-001：核心领域对象及其边界

- 状态：已采纳（Phase 1）
- 日期：2026-12-19

## 背景
现有 Host 已经有 Session/Conversation/Context/Tool Journal/Turn Journal/Turn Events/Goal 等实现，但这些对象尚未组成统一的 Runtime 领域合同。后续 Run Coordinator、可恢复 Run、事件驱动执行与 Child Runs 若直接复用现有文件名/字段，容易把 Turn 与 Run、Step 与 Action、Context State 与 Checkpoint 混为一谈。

## 决策
在 `kernel/domain/` 冻结十个核心对象：`AgentProfile`、`Session`、`Turn`、`Task`、`Run`、`Step`、`Action`、`Observation`、`Checkpoint`、`Artifact`（定义与字段见 `docs/PHASE1-DOMAIN-MODEL.md`）。明确：

- AgentProfile 只表示委员身份与配置版本；角色固定中央委员，权限档位独立；研究规划是会话模式，不是身份；Workspace 是执行资源，不属于身份配置。
- Session 是长期对话容器；Conversation Line 是 Session 内部投影，保留在 Conversation State。
- Turn 是一次用户交互边界；Run 是一次执行尝试；Turn 与 Run 分离，但 Turn 可关联多个 Run（含未来恢复/Child Runs）。
- Step 是可观察执行单元（模型生成、Action 执行、等待、聚合）；Action 是执行意图，独立 `actionId`，`providerCallId` 只作外部关联。
- Task 是可选持续目标聚合；Goal/Strategy/Plan 仍是现有实现的对象，Task 只引用它们。
- Observation 是独立可观察结果；Checkpoint 是恢复元数据合同（本阶段不实现存储）；Artifact 是产物引用元数据。
- Tool Journal、Turn Journal、Event Log、Trace、Context State 各自保持独立职责，不互相替代。

## 结果
- 后续阶段可在不改变旧运行逻辑的情况下增加 Run Coordinator/Event Store/Checkpoint 实现。
- 旧数据文件无需迁移即可被领域兼容解析器读取。
- 约束：领域模块不得依赖存储、模型、MCP、Toolkit 或 Runner；不得把现有持久化文件改名/改写。
