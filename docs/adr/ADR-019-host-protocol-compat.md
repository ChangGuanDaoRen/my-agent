# ADR-019：旧 Host 协议与事件字段兼容

- 状态：已采纳（Phase 4）
- 日期：2026-12-19

## 背景
见 `docs/PHASE4-SESSION-SCHEDULING.md`；Phase 4 需要 Session 隔离、有界并发、Invocation Context 隔离、Run Ownership 与安全 Recovery Bootstrap，同时保留 Phase 1～3 的领域模型、持久化与旧协议。

## 决策
1. 常驻 stdin/stdout 协议沿用 `{id,sessionId,text,mode,researchStage,attachments}` 与 `{action:'stop',id,sessionId}`；新增事件外层 `requestId` 字段，不删除任何旧 UI 事件字段。
2. runner 路由改为 `event.requestId ?? event.id`，兼容旧 Host；spawnHost 额外注入 `MY_AGENT_HOST_GENERATION/MY_AGENT_HOST_ID`，并透传并发配置环境变量；缺失时 generation=0。
3. 保持 Session JSONL、Conversation、Context State、Goal/Strategy/Plan、Tool Journal、Turn Journal、Run Event Log、Checkpoint、Legacy Event Adapter、四档权限与模型 Gateway 策略不变；不迁移历史文件。
4. 本阶段不实施 Phase 5：无 Child Run/Subagent、通用 Approval UI、Workflow Graph、新数据库/框架。

## 结果
新 Host 与旧客户端/旧 Host 可共存；Phase 1～3 数据与旧 UI 回放保持兼容。
