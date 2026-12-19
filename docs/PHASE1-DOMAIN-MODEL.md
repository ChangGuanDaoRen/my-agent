# Phase 1：Agent Runtime 2.0 核心领域模型与合同

> 状态：已实施（本地代码 + 纯合同测试）。本文件是 Phase 1 的实现合同；入口模块为 `kernel/domain/index.mjs`。  
> 边界：本阶段只冻结领域对象、ID、状态机、事件映射与旧数据兼容读取；不改造运行时执行路径、不做数据迁移、不实现 Run Coordinator/调度器/Event Store。

## 1. 阶段目标与范围

Phase 1 为后续的 Run Coordinator、Durable Run Runtime、事件驱动执行、Session Scheduler、Interrupt/Resume 与 Child Runs 建立共同的数据合同，必须做到：

- 统一对象：AgentProfile、Session、Turn、Task、Run、Step、Action、Observation、Checkpoint、Artifact。
- 统一 ID：新对象使用类型前缀 + UUID；旧 Session/Turn/Message/Line/Run/Step/Event ID 继续可识别，不要求迁移。
- 统一状态：Run / Step / Action / Task 状态枚举与合法转移集中定义，纯函数可测试，不静默归一化未知状态。
- 统一事件：明确 Domain Event 字段，并提供 Legacy Event Envelope v1 的非破坏性双向映射。
- 证明兼容：旧 Turn Journal、Tool Journal、Conversation State、Context State、Goal 数据可在内存中解析为领域视图，不要求改写旧文件。

实现代码位于 `kernel/domain/`，只依赖 Node 内置能力和纯领域模块；不读写文件、不调用模型/MCP/Toolkit/进程。

## 2. 核心对象定义

所有对象均为普通 JSON 可序列化对象。`validate*` / `create*` 校验核心字段，保留 `metadata` 与未知顶层扩展字段；时间均为 ISO 8601 字符串。

### 2.1 AgentProfile

- 用途：Agent 身份与配置版本的引用。
- 必填：`memberId`、`profileRevision`（正整数，创建默认 1）、`permissionLevel`（`restricted`/`executable`/`user`/`admin`，创建默认 `restricted`）。
- 固定语义：`role` 只能为 `central`（缺省/创建为 `central`）；权限档位独立于 `role`。
- 可选：`displayName`、`createdAt`、`updatedAt`、`metadata`。
- 禁止：`workspace`/`workspaces`/`workspaceId`/`researchMode`/`researchPlanning`/`sessionMode`/`mode`/`stage`/`researchStage` 等混入身份字段，校验返回 `DOMAIN_FIELD_FORBIDDEN`。
- 事实来源仍是现有 `member.json`；本阶段没有第二套配置持久化文件，也不迁移 `member.json`。

### 2.2 Session

- 用途：长期对话容器，承载 Canonical History 与 Conversation State 文件位置。
- 必填：`sessionId`（沿用旧安全 ID 规则）、`memberId`、`createdAt`。
- 可选：`updatedAt`、`title`、`metadata`。
- 禁止：`lines`/`lineId`/`activeLineId`/`parentLineId`/`forkMessageId`/`baseRefs`/`startIndex`（这些属于 Conversation State/Line）。
- Session 与 Conversation Line 不等价；`activeLineId`、分支/fork/baseRefs 仍由 `sessions/<sid>.conversation.json` 表达。

### 2.3 Turn

- 用途：一次用户交互边界，对应现有 Turn Journal 轮次。
- 必填：`turnId`（兼容现有 `turn-...` 等安全 ID）、`memberId`、`sessionId`、`startedAt`、`status`。
- 可选：`finishedAt`、`mode`（`normal`/`research_plan`，缺省 `normal`）、`researchStage`（`research`/`planning`，只能属于 `research_plan`）、`metadata`。
- Turn 状态沿用 Turn Journal：`running`/`completed`/`failed`/`cancelled`/`interrupted`。它是 Turn 状态，不是 Run 状态。
- 一个 Turn 通常启动一个主 Run，但不强制 Turn 与 Run 同一对象；同一 Turn 下可记录重试/恢复尝试与 Child Runs（后续阶段实现）。

### 2.4 Task

- 用途：跨 Turn 的持续工作目标与聚合对象，**可选**。普通问答不创建 Task。
- 必填：`taskId`、`memberId`、`status`（创建默认 `planned`）、`createdAt`。
- 可选：`sessionId`、`title`、`goalId`/`goalRevision`、`strategyId`、`planId`/`planRevision`、`updatedAt`、`metadata`。
- Goal/Strategy/Plan 是现有 `kernel/goals.mjs` 的对象，不并入 Task；Task 只保存引用（ID/revision），不重写 Goal Discovery。

### 2.5 Run

- 用途：一次具体 Agent 执行尝试。
- 必填：`runId`（新 `run-<uuid>`，兼容旧 `run-<step>-<seq>`）、`memberId`、`sessionId`、`turnId`、`status`（创建默认 `created`）、`createdAt`。
- 可选：`taskId`、`parentRunId`、`kind`（`primary`/`child`/`recovery`，缺省 `primary`）、`waitingReason`、`startedAt`、`finishedAt`、`attempt`（正整数，默认 1；有 `retryOfRunId` 时创建默认 2）、`retryOfRunId`、`error`、`metadata`。
- 约束：`kind=child` 必须有 `parentRunId`；`parentRunId`/`retryOfRunId` 不能指向自身；`waitingReason` 只能且必须在 `status=waiting` 时出现。
- Run 与 Turn 分离；后续 Child Run 通过 `parentRunId` 关联。

### 2.6 Step

- 用途：有明确起止、可观察和诊断的执行单元。
- 必填：`stepId`（新 `step-<uuid>`，兼容旧 `step-<n>`）、`runId`、`sequence`（正整数，创建默认 1）、`kind`（`model_generation`/`action_execution`/`waiting`/`aggregation`，创建默认 `model_generation`）、`status`（创建默认 `pending`）。
- 可选：`startedAt`、`finishedAt`、`parentStepId`、`metadata`。
- 模型生成与 Action 执行使用不同 `kind`；Step 不是模型 JSON 字段，也不是 Tool Call ID。

### 2.7 Action

- 用途：Agent 提出的执行意图（工具调用或未来其他 Runtime 动作）。
- 必填：`actionId`（严格新 `action-<uuid>`）、`runId`、`stepId`、`kind`（`tool_call`/`external_action`，创建默认 `tool_call`）、`name`（非空字符串）、`status`（创建默认 `proposed`）、`createdAt`。
- 可选：`input`（任意 JSON 值）、`inputRef`、`providerCallId`、`idempotencyKey`、`startedAt`、`dispatchedAt`、`finishedAt`、`metadata`。
- 约束：`providerCallId` 是外部模型/工具调用标识，**不等于 `actionId`**，不能与 `actionId` 取同一个值；`actionId` 必须通过严格新格式校验，`callId`/`call_1` 不能填入。

### 2.8 Observation

- 用途：Action 或外部交互产生的可观察结果/事件。
- 必填：`observationId`（新 `obs-<uuid>`）、`runId`、`kind`、`createdAt`。
- `kind`：`action_result`（正常结果）、`execution_error`（执行错误）、`user_input`（用户输入）、`approval_decision`（批准/拒绝）、`external_event`（外部事件）、`unknown_outcome`（需要人工核实的未知结果）。
- 可选：`actionId`、`stepId`、`payload`（任意 JSON 值）、`summary`、`metadata`。
- Observation 不是工具返回文本的别名；正常工具结果、错误、用户输入与未知结果都使用独立 Observation 记录。

### 2.9 Checkpoint

- 用途：未来用于恢复 Run 的执行状态快照的**元数据合同**。
- 必填：`checkpointId`（新 `checkpoint-<uuid>`）、`runId`、`sequence`（正整数）、`createdAt`、`snapshotVersion`（正整数，创建默认 1）。
- 可选：`eventSequence`（非负整数）、`storageRef`、`metadata`。
- 本阶段不实现 Checkpoint 写入、恢复或存储；Checkpoint 不是 Session JSONL 或上下文摘要/Context State 的别名。

### 2.10 Artifact

- 用途：需要持久保留的执行产物（报告、代码、文档、数据等）的引用元数据。
- 必填：`artifactId`（新 `artifact-<uuid>`）、`kind`、`mediaType`、`storageRef`、`createdAt`。
- 可选：`taskId`、`runId`、`stepId`（有 `stepId` 时必须同时有 `runId`）、`bytes`（非负整数）、`sha256`（64 位十六进制）、`metadata`。
- 本阶段不创建新的 Artifact Store。

## 3. 对象关系图

```mermaid
erDiagram
  AgentProfile ||--o{ Session : "memberId"
  Session ||--o{ Turn : "sessionId"
  Session ||--o{ Task : "可选 sessionId"
  Turn ||--o{ Run : "turnId"
  Task |o--o{ Run : "可选 taskId 聚合"
  Run ||--o{ Step : "runId"
  Run ||--o{ Observation : "runId"
  Run ||--o{ Checkpoint : "runId"
  Run ||--o{ Artifact : "可选 runId"
  Step ||--o{ Action : "stepId"
  Action ||--o{ Observation : "actionId"
  Task |o--o{ Artifact : "可选 taskId"
  Goal ||--o| Task : "可选 goalId/goalRevision 引用"
  Strategy ||--o| Task : "可选 strategyId 引用"
  Plan ||--o| Task : "可选 planId/planRevision 引用"
  Session ||--o{ ConversationLine : "Conversation State 内部投影"
```

- Conversation Line 属于 Session 内部投影，不是 Session 子实体身份字段；不在上述 10 个核心对象中拆分新持久化层。
- 普通对话路径：Session → Turn → Run → Step → Action → Observation；没有 Task 也可成立。

## 4. ID 规范

实现：`kernel/domain/ids.mjs`。

### 4.1 新对象 ID

| 对象 | 前缀 | 格式 | 唯一性范围 |
|---|---|---|---|
| Run | `run` | `run-<uuid>` | 全局 |
| Task | `task` | `task-<uuid>` | 全局 |
| Step | `step` | `step-<uuid>` | 全局（`sequence` 才在 Run 内唯一） |
| Action | `action` | `action-<uuid>` | 全局 |
| Observation | `obs` | `obs-<uuid>` | 全局 |
| Checkpoint | `checkpoint` | `checkpoint-<uuid>` | 全局 |
| Artifact | `artifact` | `artifact-<uuid>` | 全局 |
| Event | `evt` | `evt-<uuid>`（兼容旧 `evt-...`） | 全局 |

- 生成使用 `node:crypto` 的 `crypto.randomUUID()`，可通过 `generateUuid` 注入测试；生成器返回非法 UUID 时拒绝（`DOMAIN_ID_GENERATOR_INVALID`）。
- 严格校验 `isCanonicalDomainId`/`assertDomainId` 只接受对应前缀 + UUID；不会把 `callId` 当成 Action ID。

### 4.2 旧 ID 与外部关联 ID

| 标识 | 规则 | 语义/唯一性 |
|---|---|---|
| Session ID | `^[A-Za-z0-9._-]{1,128}$` 且非 `.`/`..`/含 `..` | 现有会话标识；不迁移到 UUID |
| Turn ID | 路径安全 ID（1..160） | 当前 `turn-...` 格式继续识别；日志路径按 Session 分目录（作用域：Session 内唯一） |
| Message ID (`_mid`) | `^m-[1-9]\d*$` | **Session 内**按 Canonical History 序号唯一 |
| Conversation Line ID | `main` 或 `^[a-z0-9][a-z0-9._-]{0,63}$` | **Session 内**唯一的分支标识 |
| Run ID（旧） | `^run-\d+-\d+$` | 兼容现有 `run-<step>-<seq>`；`runSequence` 每轮重置，旧格式只保证 Turn 内唯一（不能当全局 ID）；新生成用 UUID |
| Step ID（旧） | `^step-[1-9]\d*$` | 兼容现有 `step-<step>`；仅 Turn/Run 内唯一（不同轮可复用 `step-1`）；新生成用 UUID |
| Event ID（旧） | `^evt-...-...$` | 现有 `evt-<time>-<rand>` 继续识别；`eventId` 按随机生成、`seq` 仅在 Session 内递增 |
| `providerCallId` / 旧 `callId` | 1..200 非控制字符 | 模型/外部工具调用关联，**不全局唯一、不进入路径、不当主键** |

### 4.3 路径与输入安全

- 可进入路径的旧段必须通过 `assertPathSafeId`：只允许字母数字 `._-`、长度 ≤160、拒绝空、`.`、`..`、任意 `..` 子串、`/`、`\`、`:`、控制字符和其他非法字符。
- Session ID 同样拒绝路径穿越；所有对象校验器拒绝非法 UUID/前缀、超长、控制字符与错误类型。
- `providerCallId` 仅用于关联，不作为 Action ID 或业务主键；如未来需要落盘文件名，调用方必须另行做文件名编码/白名单，不能直接拼接。

## 5. 状态集合与转移规则

实现：`kernel/domain/states.mjs`。所有转移均为纯函数；非法状态/转移抛 `DomainError`（`code` 可识别）；`transition*` 不修改输入对象；同态迁移被拒绝；终态不能回到运行态。

### 5.1 Run

状态：`created`、`queued`、`running`、`waiting`、`interrupted`、`cancelling`、`completed`、`failed`、`cancelled`。  
等待原因（独立字段 `waitingReason`）：`user_input`、`approval`、`external_action`、`child_run`、`outcome_reconciliation`。终态：`completed`、`failed`、`cancelled`（`interrupted` 可恢复，不是终态）。

```text
created   → queued | running | cancelled | failed
queued    → running | cancelled | failed | interrupted
running   → waiting | cancelling | completed | failed | interrupted
waiting   → running | cancelling | failed | interrupted
interrupted → queued | running（必须显式 { resume: true }） | cancelled
cancelling → cancelled | failed | interrupted
completed / failed / cancelled → 终态，无出边
```

- `waiting` 必须带合法 `waitingReason`；非 `waiting` 不能带 `waitingReason`（`RUN_WAITING_REASON_*`）。
- `interrupted → queued/running` 必须显式 `{ resume: true }`（`RUN_RESUME_REQUIRES_EXPLICIT`）；恢复时清理 `finishedAt`。
- 时间字段：首次进入 `running` 写 `startedAt`；进入终态写 `finishedAt`；离开 `waiting` 清 `waitingReason`。

### 5.2 Step

状态：`pending`、`running`、`waiting`、`completed`、`failed`、`cancelled`、`skipped`。终态：`completed`、`failed`、`cancelled`、`skipped`。

```text
pending → running | waiting | skipped | cancelled
running → waiting | completed | failed | cancelled
waiting → running | completed | failed | cancelled
completed / failed / cancelled / skipped → 终态
```

- `kind`：`model_generation`、`action_execution`、`waiting`、`aggregation`。
- 时间字段：进入 `running` 写 `startedAt`；终态写 `finishedAt`。

### 5.3 Action

状态：`proposed`、`awaiting_approval`、`authorized`、`dispatching`、`dispatched`、`succeeded`、`failed_confirmed`、`not_dispatched`、`outcome_unknown`、`cancelled`。终态：`succeeded`、`failed_confirmed`、`not_dispatched`、`cancelled`；`outcome_unknown` 是冻结待核实状态，不是终态。

```text
proposed          → awaiting_approval | authorized | cancelled | not_dispatched
awaiting_approval → authorized | cancelled | not_dispatched
authorized        → dispatching | cancelled | not_dispatched
dispatching       → dispatched | failed_confirmed | outcome_unknown
dispatched        → succeeded | failed_confirmed | outcome_unknown
outcome_unknown   → succeeded | failed_confirmed | not_dispatched | cancelled（必须显式 { verified: true }）
```

- `outcome_unknown` 绝不能转回 `dispatched`/`dispatching`/`authorized`/`awaiting_approval`/`proposed`；即使 `verified: true` 也返回 `ACTION_OUTCOME_UNKNOWN_NO_REDISPATCH`，禁止自动重新派发。
- 从 `outcome_unknown` 进入其余已确认状态必须显式 `{ verified: true }`，否则 `ACTION_OUTCOME_UNKNOWN_REQUIRES_VERIFICATION`。
- 时间字段：首次进入 `dispatching` 之后写 `startedAt`；`dispatched` 写 `dispatchedAt`；终态写 `finishedAt`。

### 5.4 Task

状态：`planned`、`active`、`blocked`、`completed`、`failed`、`cancelled`、`archived`。  
执行终态：`completed`/`failed`/`cancelled`（只允许归档到 `archived`）；`archived` 是吸收终态。

```text
planned   → active | cancelled | archived
active    → blocked | completed | failed | cancelled
blocked   → active | failed | cancelled
completed → archived
failed    → archived
cancelled → archived
archived  → 无出边
```

- 每次迁移更新 `updatedAt`。
- 普通问答不创建 Task；Task 只承载跨 Turn 持续目标，可引用 Goal/Strategy/Plan。

### 5.5 旧状态映射（只读兼容）

- Turn Journal 状态 `running`/`completed`/`failed`/`cancelled`/`interrupted` 保留为 Turn 状态，**不直接当 Run 状态**。
- Tool Journal 旧状态通过 `mapLegacyToolState` 显式映射到 Action 状态，未知旧状态抛 `DOMAIN_UNKNOWN_LEGACY_STATE`，不静默归一化：

| Tool Journal 旧状态 | Action 状态 |
|---|---|
| `prepared` | `authorized` |
| `dispatching` | `dispatching` |
| `dispatched` | `dispatched` |
| `result_received` | `dispatched`（结果已收到但未持久化） |
| `result_persisted` | `succeeded`（`status=error/failed` 时 `failed_confirmed`） |
| `not_dispatched` | `not_dispatched` |
| `failed_confirmed` | `failed_confirmed` |
| `cancel_requested` | `outcome_unknown`（取消请求未确认，不假设已取消） |
| `outcome_unknown` | `outcome_unknown` |

## 6. Event Envelope 合同与映射

实现：`kernel/domain/events.mjs`。不修改 `server/turn-events.mjs` 的现有写入/持久化/回放流程。

### 6.1 Legacy Event Envelope v1（保持原格式）

字段：`v=1`、`eventId`、`seq`、`memberId`、`sessionId`、`turnId`、`runId`、`callId`、`stepId`、`timestamp`、`type`、`status`、`usage`，以及旧事件扩展字段（`phase`、`text`、`step`、`tool`、`input` 等）。`validateLegacyEventEnvelope` 只校验+克隆，不丢未知字段，不要求重写旧 JSONL。

### 6.2 Domain Event（新规范字段）

- 必填：`eventId`、`schemaVersion`（当前 1）、`sequence`（正整数）、`occurredAt`（ISO 时间）、`type`、`memberId`、`sessionId`、`payload`（普通 JSON 对象）。
- 可选：`turnId`、`taskId`、`runId`、`stepId`、`actionId`、`observationId`、`providerCallId`、`correlationId`、`causationId`。
- 可扩展：`payload` 保存事件数据；未知顶层字段保留；`schemaVersion` 与旧 `v` 是两个独立字段。

| Legacy v1 | Domain Event | 说明 |
|---|---|---|
| `v` | `schemaVersion` | **不是直接同名版本**：旧信封 v=1；Domain schemaVersion 另有自己的合同版本 |
| `eventId` | `eventId` | 旧 evt-... 继续可识别 |
| `seq` | `sequence` | 旧 seq 为 Session 内递增 |
| `timestamp` | `occurredAt` | 统一时间字段 |
| `type` | `type` | 可扩展事件类型，不强制固定枚举 |
| `memberId`/`sessionId` | 同名字段 | 必备归属 |
| `turnId`/`runId`/`stepId` | 同名字段 | 可选关联 |
| `taskId`/`actionId`/`observationId`/`correlationId`/`causationId` | 同名字段 | 若旧扩展中存在则提升；不臆造 |
| `callId` | `providerCallId` | **只映射为外部调用关联，不变成 `actionId`** |
| `status`/`usage` 及其他字段 | `payload.status`/`payload.usage`/`payload.*` | 保留数据与未知扩展；反向映射可还原 |
| 未知顶层字段 | `payload` 中同名键 | 不丢弃 |

- `fromLegacyEventEnvelope(raw)` 与 `toLegacyEventEnvelope(event)` 为纯内存视图转换；返回的旧信封仍是 v=1 结构，`callId` 只来自 `providerCallId`，没有时写 `null`。
- 当前已实现流程不双写、不替换 Event Store；后续阶段再决定是否把 Domain Event 落盘。

## 7. 现有持久化数据映射

| 当前实现/文件 | 当前语义 | 新领域模型对应关系 | 本阶段处理 |
|---|---|---|---|
| `kernel/<sid>.jsonl` | 原始会话消息历史（含旧事件行） | Session 的 Canonical History | 只读解析；不改写、不迁移 |
| `sessions/<sid>.conversation.json` | Conversation Line / 分支与活动历史投影 | Conversation State / Conversation Line Projection（不是 Session） | `parseLegacyConversationState` 只读兼容 |
| `sessions/<sid>.controls.jsonl` | 分支控制审计 | Conversation 控制事件 | 保留原格式，不重写 |
| `turns/<sid>/<turnId>.json` | Turn Journal（轮次状态/阶段/调用/用量） | Turn 的日志视图（Turn ≠ Run） | `parseLegacyTurnJournal` 只读兼容 |
| `turns/<sid>/tools/<turnId>.json` | Tool Journal（工具状态机） | 旧工具调用到 Action 的状态/调用映射 | `parseLegacyToolJournal` 只读兼容 |
| `events/<sid>.jsonl` | 当前版本化事件信封 | Legacy Event Envelope v1 → Domain Event | 纯映射函数，不重写文件 |
| `kernel/context/<sid>.json` | Context State（压缩块/pin/版本） | Context State，不是 Checkpoint | `parseLegacyContextState` 只读兼容 |
| Goal / Strategy / Plan 数据 | 用户目标、策略、计划 | Task 的可选关联对象（只引用 ID/revision） | `legacyGoalRefs` 只提取引用，不自动建 Task |
| `member.json` / `data/mcp.json` 等 | 委员配置/挂载配置 | AgentProfile 引用来源；本阶段不新建配置存储 | 不迁移、不双写 |

关键概念边界（可由兼容测试验证）：

1. Session ≠ Conversation Line；`activeLineId`/`baseRefs`/`startIndex` 留在 Conversation State。
2. Turn ≠ Run；Turn Journal 的状态不是 Run 状态机状态。
3. Step ≠ Action；Step 是执行单元（模型生成/动作执行/等待…），Action 是执行意图。
4. 模型 `callId` ≠ `actionId`；旧 Tool Journal 的 `callId` 仅提供 `providerCallId`。
5. Tool Journal ≠ Turn Journal ≠ Event Log；三者的职责和状态机分离。
6. Context State ≠ Checkpoint；压缩摘要/块不是可恢复执行快照。
7. Event Log ≠ Trace；Trace 是诊断投影，不代替事件账本。
8. Goal/Strategy/Plan ≠ Task；Goal 不会自动成为 Task。

## 8. Goal / Strategy / Plan 与 Task 的边界

- 现有 `kernel/goals.mjs` 继续拥有 Goal（目标/版本/确认）、Strategy（路径/选定）、Plan（方案/批准/执行 checkpoint）；本阶段不重写 Goal Discovery、不修改批准逻辑和 `kernel/goals.mjs`。
- Task 是可选 Runtime 聚合对象：只有当确实需要跨 Turn 持续跟踪目标/状态或拆分长期工作时才显式创建。
- Task 通过 `goalId`/`goalRevision`/`strategyId`/`planId`/`planRevision` 引用现有对象；引用不授予执行权限，不等于目标确认或计划批准。
- 旧 Goal 数据通过 `legacyGoalRefs(goal)` 可得到引用字段；函数不会创建 Task、不会回写 Goal。
- 普通问答没有 Task；不得把所有 Goal 自动当 Task，也不得把每条用户消息转成 Task。

## 9. Checkpoint / Artifact / Context Projection 边界

- **Canonical History**：`kernel/<sid>.jsonl`，只追加的事实记录；不是 Checkpoint。
- **Context State**：`kernel/context/<sid>.json`，压缩块、保护/版本与投影配置；不是 Checkpoint。Context Manager 仍由现有模块管理，本阶段不改变其行为。
- **Active Projection**：每轮现场计算的模型可见上下文；不是持久化实体。
- **Checkpoint**：未来恢复 Run 所需执行状态快照的元数据合同（`checkpointId/runId/sequence/createdAt/snapshotVersion/eventSequence?/storageRef?`）；本阶段不实现写入/恢复/存储，不把 Session/Context State 当 Checkpoint。
- **Artifact**：需持久保留的外部产物引用元数据（kind/mediaType/storageRef/…）；不新建 Artifact Store，不把工具结果文本直接当 Artifact 对象。
- **Trace**：诊断/观察投影，不是 Event Log，也不是 Checkpoint。

## 10. Schema 版本策略

1. `Legacy Event Envelope v1` 的 `v: 1` 保持原样；`server/turn-events.mjs` 继续按现有格式写事件和回放，本阶段不改动。
2. Domain Event 的 `schemaVersion` 独立演进；当前为 `1`。校验器拒绝未知 `schemaVersion`（`DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION`），不静默降级。
3. 向后兼容采用“加字段/加 payload 键”而非改旧文件/改旧字段语义；未知扩展字段和 metadata 在解析/校验中保留。
4. 未来破坏性变更需新增 schemaVersion 与显式迁移器/双读方案；不能把 `v` 与 `schemaVersion` 混为一谈，也不能将旧 `callId` 当 `actionId`。
5. 本阶段不做任何历史数据迁移、双写或格式切换；后续迁移必须另行批准并遵循 ADR-005。

## 11. 本阶段明确不做

- 不拆分或重写 `kernel/agent.mjs` 的 `runTurn()`；不实现 Run Coordinator、Session Actor/Scheduler、跨 Session 并发、Interrupt/Resume/Child Run。
- 不改变 `kernel/main.mjs` 当前串行队列与 `current`/`lastSessionId`/共享 runtime 逻辑；不改 `server/runner.mjs` 的 Host 生命周期。
- 不实现新的 Event Store、Checkpoint Store、Artifact Store；不改变 Turn Journal / Tool Journal / Turn Events / Conversation / Context Store 的持久化方式。
- 不做任何用户数据迁移、双写或格式切换；不改用户数据目录、不重写旧 JSONL。
- 不实现/修改审批、暂停、恢复、Child Run；不重构 Prompt Composer / Context Manager；不改模型协议、模型路由、Gateway、权限、工具执行和文件写入逻辑。
- 不重写 Goal/Strategy/Plan；不修改 MCP、Skills、Rules、agent-toolkit 或其他仓库；不引入第三方运行时依赖或 TypeScript 编译。

## 12. 后续阶段依赖

Phase 1 为以下阶段提供合同与测试基线（本阶段不实施）：

- Phase 2：Run Coordinator 与 Run 生命周期（创建/排队/等待/取消/恢复/重试）按 `RUN_STATES`、`waitingReason`、`parentRunId` 驱动。
- 后续 Event-driven Execution：Domain Event 规范、Legacy v1 映射、seq/eventId 关联与 Trace 的分离。
- Durable Run/Interrupt/Resume：基于 Checkpoint 元数据合同定义快照写入与恢复；不得复用 Context State 冒充 Checkpoint。
- Session Scheduler：Session/Turn/Run 边界与 Session 内 Message/Line ID 作用域保持不变。
- Child Runs：通过 `parentRunId` 与 `Run.kind='child'` 扩展；不改 Action `outcome_unknown` 的禁止自动重新派发约束。
- 旧数据迁移（如需要）：先建立显式 dry-run 迁移器、备份与回滚方案，再按 ADR-005 执行。

## 13. 实现与测试对应

| 模块 | 职责 |
|---|---|
| `kernel/domain/errors.mjs` | `DomainError` 及统一 `code` |
| `kernel/domain/ids.mjs` | 新 UUID 前缀 ID、旧 ID/`providerCallId`/路径安全校验、工厂 |
| `kernel/domain/states.mjs` | Run/Step/Action/Task 枚举、转移表、纯断言/转换/时间戳更新、waitingReason 校验 |
| `kernel/domain/entities.mjs` | 10 种对象的工厂/校验器、JSON 可序列化、关联约束、metadata/扩展保留 |
| `kernel/domain/events.mjs` | Domain Event 校验/工厂、Legacy v1 校验与双向映射 |
| `kernel/domain/compat.mjs` | Turn/Tool Journal、Conversation State/Line、Context State、Goal 引用兼容解析（不读写盘） |
| `kernel/domain/index.mjs` | 统一出口 |

测试：`tests/domain-ids-states.test.mjs`、`tests/domain-entities.test.mjs`、`tests/domain-events-compat.test.mjs`；并运行全量 `npm test`。
