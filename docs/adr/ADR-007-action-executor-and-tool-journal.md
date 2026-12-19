# ADR-007：Action Executor 与 Tool Journal 集成

- 状态：已采纳（Phase 2）
- 日期：2026-12-19

## 背景
Phase 1 规定 Action 是执行意图、Observation 是标准化结果、Tool Journal 仍是当前阶段副作用安全日志。工具执行需要独立模块生成 Action 身份、复核权限/规划白名单、维护 Tool Journal 顺序并把结果转换为 Observation，同时不能复制 agent-toolkit 或绕过既有恢复屏障。

## 决策
1. `kernel/runtime/action-executor.mjs` 负责 `createActionForRequest()` 生成规范 `actionId`（`action-<uuid>`），保留模型调用 ID 为 `providerCallId`，绑定 Run 与 Action Execution Step；Action Executor 不请求模型、不推进下一模型步、不修改权限档位。
2. 每次工具调用有独立 `action_execution` Step；Coordinator 管理 Step `sequence`（Run 内递增）与状态机，Action Executor 负责 Action 状态迁移（`proposed→authorized→dispatching→dispatched→succeeded/failed_confirmed`，预派发拒绝 `not_dispatched`，取消/未知 `outcome_unknown`）与 Observation 创建（`action_result`/`execution_error`/`unknown_outcome`）。
3. Tool Journal 继续使用 `turns/<sid>/tools/<turnId>.json` 和原状态顺序：先写 dispatching/dispatched 再调用工具；`result_received`（含脱敏/治理结果与 resultMessage）先于历史落盘；历史落盘后标 `result_persisted` 才发 `tool_result` 事件；取消时写 `cancel_requested→outcome_unknown`；不自动重派发 `outcome_unknown`。
4. 新日志条目附加 `actionId/providerCallId/modelStepId/observationId/actionState`；旧条目无这些字段仍可读与恢复。`parseLegacyToolJournal` 对旧条目沿用 Phase 1 映射；对新条目优先保留已存 `actionState`。
5. 预派发校验/权限/工具不存在：不调用工具，Action 记 `not_dispatched`；为兼容旧 Tool Journal 的既有语义，日志仍记 `failed_confirmed`（随后经统一结果路径落 `result_received/result_persisted`），并以 `actionState: not_dispatched` 标明精确状态。恢复屏障与 `not_dispatched` 安全补历史逻辑不变。
6. 权限与规划复核不仅在模型工具清单过滤时执行，Action Executor 执行前再次用 `isToolAllowedForMember`/`isPlanAllowed` 校验，不信任模型返回的工具名或 MCP annotations。

## 结果
- 每个工具调用的副作用生命周期可追溯到 Action/Observation/Step，且 Tool Journal 恢复安全语义不回退。
- 代价：日志增加字段、Coordinator 与 Executor 之间需要回调回写历史；没有改变旧 Tool Journal 文件格式兼容性，不迁移历史日志。
