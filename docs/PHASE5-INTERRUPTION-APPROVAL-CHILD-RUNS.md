# Phase 5：通用 Interruption / Approval / Resume 与 Optional Child Runs

基线：Phase 4 `9c373fb43bac827a121826ec7af8b43d036504dc`（本次开始时远端 `main` 复核一致）。

## 1. Phase 5.0 审计（真实代码）

### 1.1 现有 Run / Step / Action / Observation 状态机
- 权威枚举在 `kernel/domain/states.mjs`：
  - Run：`created → queued → running → waiting → running / cancelling → …`；`interrupted → queued/running`（`resume:true`）；终态 `completed/failed/cancelled`。`waitingReason` 必须且只能与 `waiting` 同时出现，枚举 `user_input/approval/external_action/child_run/outcome_reconciliation`。
  - Step：`pending/running/waiting/completed/failed/cancelled/skipped`；`waiting` 已支持但 Coordinator 尚未使用等待对象。
  - Action：`proposed/awaiting_approval/authorized/dispatching/dispatched/succeeded/failed_confirmed/not_dispatched/outcome_unknown/cancelled`。`awaiting_approval` 与 `authorized` 已存在；`outcome_unknown` 冻结，人工核实 `verified:true` 才可进终态，且永不可回到可派发状态。
  - Observation：`action_result/execution_error/user_input/approval_decision/external_event/unknown_outcome`。
- `runCoordinator` 当前只有模型循环与工具 dispatch/finalize 两条路径；`waiting` 仅在异常 catch 里因未决副作用设置 `waiting outcome_reconciliation`，不会从模型/策略请求进入等待。`run/created/started/queued/waiting/interrupted/resumed/completed/failed/cancelled` 已存在，Event Projection 与 Phase 3 Checkpoint 完整。

### 1.2 现有 waiting / interrupted / outcome_unknown 处理
- `waiting outcome_reconciliation`：`Action outcome_unknown` 或 Tool Journal 未决，`recoverRun` 再次进入 `waiting outcome_reconciliation` 并阻断；`Recovery Bootstrap` 跳过（不自动解除、不重新派发）。
- `interrupted`：`recoverRun` 在确认无未决副作用后把 `created/queued/running` 置为 `interrupted`，`resumeRun` 校验后从 Checkpoint/Reassemble 继续，保留原 Run ID/Step。
- `outcome_unknown`：Tool Journal `dispatching/dispatched/cancel_requested/outcome_unknown` 不写假历史；恢复只诊断/等待人工核实。
- **缺口**：没有持久化 Interruption/Approval/ResumeRequest；`waiting` 仅状态字段；`Action awaiting_approval` 从未被 Coordinator/ActionExecutor 进入；没有 `interruption/*`/`approval/*` 事件；`recoverRun` 对 `waiting` 非 outcome 的 Run 直接保持 waiting 但无对象可续跑。

### 1.3 Action Executor 当前授权与派发顺序
- `kernel/runtime/action-executor.mjs`：`dispatch()` 先写 Tool Journal `prepared` → 参数/工具存在/`isToolAllowedForMember`/`isPlanAllowed`（任一失败直接 `not_dispatched`） → `beforeToolCall` → 检查 abort → `authorized` → `dispatching` → Tool Journal `dispatching` → `dispatched` → 真正 `tool.execute` → catch 分类（只读合同可 `failed_confirmed`，否则 `outcome_unknown`）。
- 政策是二元 allow/deny；没有 `require_approval`；没有审批与 Action 参数指纹绑定；没有恢复后重新校验当前权限的等待路径。

### 1.4 Event Store / Checkpoint / Projection / Recovery 接口
- `event-store.mjs`：JSONL 严格序号、eventId 幂等/冲突、fsync、尾部损坏显式备份截断、中间损坏拒绝；`projection.mjs` 纯函数 reducer + 可丢弃缓存；`checkpoint-store.mjs` 快照 sha256、tmp/rename、先快照后 `checkpoint/created`；`run-persistence.mjs` 串行追加并维护 projection；`run-recovery.mjs` 恢复/补历史/阻断未知副作用；`run-admission.mjs` 准入写 `run/created+queued`；`run-owner.mjs` 独立 `owner.json` + 文件锁 + PID。
- 新等待对象、Approval、Resume Request、Child Request/Result 必须走同一 Event Log/Projection/文件原子写入，不创建第二套事实源。

### 1.5 Phase 4 调用边界
- `host-service.mjs → SessionActor（同 Session FIFO/单活跃）→ Scheduler（默认并发 2、可配 1）→ RuntimePool/Lease → runCoordinator`。
- 取消 `action:'stop'` 不进 FIFO，按 requestId/sessionId 立即路由；Steering/Follow-up 仍按 Session queue 文件；Host 输出外层 `requestId`，runner 用 `event.requestId ?? event.id`。
- `Recovery Bootstrap` 启动屏障 + 750ms 周期扫描；alive Owner 跳过，queued 重排，interrupted 重新入队。
- Phase 4 遗留评估：Actor 无空闲回收（不会阻断 Phase 5，登记后续硬化）；Owner PID 无进程启动时间校验（不阻断单机 Phase 5，登记）；750ms 全量扫描成本需控制新增等待状态扫描（Phase 5 扫描限制在非终态 Run 的等待目录/文件）；API 同 Session 运行中拒绝保留，Child Run 使用独立子 Session + 独立 Actor 走 Scheduler，不绕过 Session Actor。

### 1.6 当前 UI/API 提交、停止与状态
- `server/runner.mjs`：`streamTurn` 常驻 Host stdin 请求 `{id,sessionId,text,attachments,mode,...}`；pending map 等待 `final`；`stopSession` 发 `{id,action:'stop'}`；`streamTurn` 以同 Session 运行中拒绝（409/`SESSION_RUNNING`）；`finishTurn` 写 transcript。
- `server/api.mjs`：`POST /api/members/:id/sessions/:sid/messages` 提交消息；`POST .../stop`；`GET .../trace`；`GET .../queue`；成员状态取 `runner.isRunning/isQueued`。
- 当前 UI (`public/assets/member.js`) 展示 live tool/thinking/text 与 `final`，无等待对象/审批/恢复/父子 Run 视图。

### 1.7 agent-toolkit 职责
- agent-toolkit 是独立执行引擎，负责自己的 Capability Registry、Provider、Approval Runtime、Workflow Runtime、Worker Runtime；my-agent 只把其作为 MCP 工具调用并映射外部等待状态（`external_action`），不复制、不替换其运行时。my-agent 自己的 Approval 只约束 Host 本地 Action（内置工具与 MCP 工具调用）。

### 1.8 Phase 5 复用/扩展/新增模块
复用：领域 Run/Step/Action/Observation、Event Store、Projection、Checkpoint、RunPersistence、RunRecovery、RunOwner、RunAdmission、SessionActor、Scheduler、RuntimePool、HostService、Recovery Bootstrap、Tool Journal、Turn Journal、四档权限与 `mcp/policy.mjs`。
新增：
- `kernel/domain/interruptions.mjs`（Interruption/Approval/ResumeRequest/ChildRunRequest/ChildResult）
- `kernel/runtime/interruption-store.mjs`（等待对象/审批/恢复/子任务文件 + 事件持久化）
- `kernel/runtime/resume-coordinator.mjs`（统一解决/幂等/恢复/调度入口）
- `kernel/runtime/approval-manager.mjs`（策略 require_approval、绑定指纹、决策、失效；不执行工具）
- `kernel/runtime/child-run-manager.mjs`（子 Run 创建、调度、结果收集、取消、聚合、恢复）
- `kernel/runtime/action-policy.mjs`（Action Policy 判定 + fingerprint）
- 扩展 `ActionExecutor`、`RunCoordinator`、`HostService`、`RecoveryBootstrap`、`server/runner.mjs`、`server/api.mjs`、`public/assets/member.js`、`server/trace.mjs`。

## 2. Phase 5 对象合同

- Interruption：`{ interruptionId, runId, stepId, kind, status, reason, requestedBy, createdAt, resolvedAt, expiresAt, payload, resolution, schemaVersion:1 }`；`status ∈ pending/resolved/cancelled`；`pending → resolved|cancelled`，终态不可复活；`kind ∈ user_input/approval/external_action/child_run/outcome_reconciliation`。
- Approval：`{ approvalId, runId, stepId, actionId, requestedBy, permissionSnapshot, policyVersion, actionFingerprint, status, decision, decidedBy, createdAt, decidedAt, schemaVersion }`；`status ∈ pending/approved/denied/cancelled/invalidated`；`pending → approved|denied|cancelled|invalidated`，`approved → invalidated|cancelled`；decision 必须与终态一致；fingerprint 为 64 位 sha256。
- ResumeRequest：`{ resumeRequestId, runId, interruptionId, source, resolution, idempotencyKey, createdAt, status, requestedBy, appliedAt, rejectedAt, error, schemaVersion }`；`pending → applied|rejected`；`idempotencyKey` 在 Run 内唯一，重复提交返回同一请求/结果，不重复入队。
- ChildRunRequest：`{ requestId, parentRunId, parentStepId, objective, input, contextRefs, expectedOutput, allowedCapabilities, createdAt, parentSessionId, memberId, childSessionId, status, schemaVersion }`；Child Run 使用同一领域 `Run`，`kind='child'`，带 `parentRunId/parentStepId/childRequestId`。
- ChildResult：`{ childRunId, parentRunId, requestId, status, summary, output, artifactRefs, error, completedAt, schemaVersion }`；status ∈ `completed/failed/cancelled/waiting/outcome_unknown`。

## 3. 状态机（目标实现合同）

- Run 等待：`running → waiting(reason)` 必须先在 Run 目录原子写 Interruption（及 Approval 如适用）→ 追加 `interruption/created`（必要时 `approval/requested`）→ 追加 Checkpoint → `run/waiting`；Checkpoint 包含 messages/steps/actions/observations 与等待引用。Resume 统一 `Run waiting → run/resume_requested → running(run/resumed)`，由 Coordinator 按恢复语义继续。
- Interruption/Approval/Resume/ChildRequest 状态转换均由 `kernel/domain/interruptions.mjs` 纯函数校验。
- Child Run：`created → queued → running → completed/failed/cancelled`（复用现有 Run 状态机）；Parent 等待 `waiting/child_run` 并释放主执行槽位；ChildRunManager 仅通过父 Run 的 Resume 路径恢复父 Run，不直接改父 Step/Action/历史。

## 4. 持久化与事件（设计）

- 目录：`runs/<sessionId>/<runId>/interruptions/<interruptionId>.json`、`approvals/<approvalId>.json`、`resumes/<resumeRequestId>.json`、`children/<requestId>/request.json`；子 Run 结果写入其独立 Run 目录 `child-result.json`。
- Run Event Log 新增（schemaVersion 1，payload 持久化完整实体快照，可重建 Projection）：
  - `interruption/created`、`interruption/resolved`、`interruption/cancelled`
  - `approval/requested`、`approval/decided`、`approval/invalidated`
  - `run/resume_requested`、`run/resume_rejected`
  - `child/requested`、`child/result_recorded`、`child/cancelled`
- 保留全部旧事件/旧 Session JSONL/Conversation/Context/Goal/Strategy/Plan/Tool Journal/Turn Journal/Turn Event/Checkpoint 格式，不迁移历史文件。
- 幂等与副作用安全：同一 Interruption 只能解决一次；同幂等键 ResumeRequest 返回已有结果；Action 审批绑定 `actionFingerprint=sha256(canonical runId/stepId/actionId/tool/input/providerCallId)`；参数变化使 Approval invalidated；恢复/派发前重新跑当前权限、plan mode 与工具策略；`outcome_unknown` 永不因审批/恢复回到可派发状态；已派发未知副作用继续进入 `waiting outcome_reconciliation` 阻断，不自动解除、不自动重派发。

## 5. 分阶段实施与验收

| 阶段 | 内容 | 状态 |
|---|---|---|
| Phase 5.0 | 审计、领域对象、状态机、ADR、纯领域测试 | 已完成 |
| Phase 5.1 | 通用 Interruption Runtime + 持久化 | 已完成（Interruption 文件/事件/Projection/Checkpoint/幂等解决/取消/扫描；审批与子任务接入在 5.2/5.4） |
| Phase 5.2 | Approval 生命周期（策略/指纹/决策/失效） | 已完成（Action awaiting_approval → Approval/Interruption/Run waiting；恢复后重新校验与派发在 5.3） |
| Phase 5.3 | 统一 Resume Coordinator 与崩溃恢复 | 已完成（resolve/幂等/拒绝/应用/崩溃窗口扫描；Host 等待恢复经 Scheduler/Actor；待审批无决策保持等待） |
| Phase 5.4 | 单 Child Run 生命周期 | 已完成（显式委派、独立子 Session/Run/Owner/Event/Checkpoint、能力白名单、结果交付；未默认创建） |
| Phase 5.5 | 多 Child Run 聚合、取消、恢复 | 已完成（并行聚合、部分失败、子审批、父/子崩溃恢复、父取消传播、兄弟取消隔离、迟到结果、重复幂等、未知副作用阻断） |
| Phase 5.6 | API / UI / Trace 与全量验收 | 已完成（Run 树/审批/恢复/取消 API、面板等待/审批/子任务展示与操作、Trace spans/timeline、真实子进程崩溃恢复测试；全量 npm test 与 ui:check 见最终报告） |

每阶段单独提交并补充测试；所有阶段完成后才更新「已完成」。

## 6. Phase 4 遗留硬化事项

1. SessionActor 空闲回收：不阻断 Phase 5；本阶段只确保等待 Run 不长期占 Actor active 槽位（等待后请求结束，Actor 可回收/复用）。后续单独做空闲回收。
2. Run Owner 进程身份：当前 PID 存活 + owner 文件锁足以避免单机误恢复；`processStartedAt` 尚未与 OS 进程启动时间比对，登记为后续硬化，不在 Phase 5 顺手改 Owner 格式。
3. 750ms 全量扫描：Phase 5 新增等待发现仅扫描非终态 Run 的等待文件，并复用/扩展现有 bootstrap 结果诊断，测量测试耗时；不改变现有调度语义。
4. HTTP API 同 Session 运行中拒绝：保留现状；等待请求结束后同一 Session 可继续发消息，恢复由统一 Resume API 触发，不绕过 Host 调度。
