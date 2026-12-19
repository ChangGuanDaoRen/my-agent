# ADR-005：旧数据兼容与非破坏性迁移原则

- 状态：已采纳（Phase 1）
- 日期：2026-12-19

## 背景
用户数据目录中存在大量历史 JSONL 与状态 JSON：`kernel/<sid>.jsonl`、`sessions/<sid>.conversation.json`、`sessions/<sid>.controls.jsonl`、Turn Journal/Tool Journal、`events/<sid>.jsonl`、Context State、Goal/Strategy/Plan 等。Phase 1 不能要求用户改格式，也不能擅自迁移历史数据。

## 决策
1. **读兼容不写盘**：`kernel/domain/compat.mjs` 提供纯内存解析/映射（`parseLegacyTurnJournal`、`parseLegacyToolJournal`、`parseLegacyConversationState`、`parseLegacyConversationLine`、`parseLegacyContextState`、`legacyGoalRefs`）；不导入 `fs`，不启动进程，不修改旧文件。
2. **不迁移、不双写**：本阶段不执行历史数据迁移、不改变现有写入路径；旧数据不需要为适配新模型立即改写。现有 `server/turn-events.mjs`、`kernel/tool-journal.mjs`、`server/turn-journal.mjs`、`kernel/conversation.mjs`、`kernel/context/store.mjs`、`kernel/goals.mjs` 的运行行为保持不变。
3. **保留未知字段**：兼容解析与事件映射不丢弃无法识别的扩展字段（保留在返回的 `journal`/`line`/`state`/`payload` 中）；未知旧状态不静默归一化为默认值，而是报错。
4. **明确概念映射而非混用**：
   - Session Canonical History 保持 Session 事实；Conversation State 是分支投影，不是 Session。
   - Turn Journal 是 Turn 日志，不是 Run；Tool Journal 的 `callId` 只映射为 `providerCallId`，不生成 Action ID；Context State 不是 Checkpoint；Goal/Strategy/Plan 不自动变成 Task。
5. **未来迁移门槛**：任何真正迁移必须先有独立 dry-run、备份/回滚方案、upsert/幂等和用户授权；不得用兼容解析器偷偷回写旧文件。

## 证据与测试
- `tests/domain-events-compat.test.mjs` 用内存 fixture 覆盖 Legacy Event Envelope v1、Turn Journal、Tool Journal、Conversation State/Line、Context State、Goal 引用解析，并断言原对象未修改、未知字段保留、`callId` 不被误判、Context State 不能通过 Checkpoint 校验。
- 领域模块纯逻辑测试检查 `kernel/domain/*.mjs` 不依赖文件系统/进程/网络/MCP/Toolkit。

## 结果
- Phase 1 可以在完全不触碰用户数据和现有运行路径的情况下冻结合同。
- 后续 Phase 2+ 如需持久化新领域对象，必须另立 ADR 定义存储与迁移，不复用本决策进行隐式迁移。
