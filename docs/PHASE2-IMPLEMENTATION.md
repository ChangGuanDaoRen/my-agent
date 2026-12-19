# Phase 2：Run Coordinator 与 Agent Loop 分离（实施说明）

> 状态：已实施（本地代码 + 回归测试）。遵守 `docs/PHASE1-DOMAIN-MODEL.md` 与 `docs/adr/ADR-001..005` 的核心合同；本文件记录 Phase 2 的真实执行路径、模块边界与兼容方案。未进入 Phase 3（无 Event Store / Checkpoint Store / Durable Resume / Session Actor / 跨 Session 并发 / Child Run）。

## 1. 审计基线与调用关系（实施前）

### 1.1 旧 `runTurn()` 调用图

```text
server/runner.mjs runTurn/streamTurn (或 elevated-worker)
  └─ kernel/main.mjs serve (常驻进程，串行队列)
       └─ kernel/agent.mjs runTurn()
            ├─ createRuntime (如未传入) → runtime.refreshTools()
            ├─ resolve permissions/plan filters: isToolAllowedForMember / isPlanAllowed
            ├─ loadActiveLine → recoverToolJournals (恢复屏障) → createToolJournal
            ├─ hooks: turn.started
            ├─ prepareActiveContext + composeSystemPrompt (并行)
            │    ├─ Context Manager (压缩/分支/budget)
            │    └─ Prompt Composer
            ├─ appendHistoryLocked(user message)
            ├─ 循环 step = 1..maxSteps:
            │    ├─ drainSteering → step_start
            │    ├─ enforceRequestBudget → streamChat(流式解析)
            │    ├─ emit step_end / step/text → 无工具调用则落 assistant 历史
            │    │    └─ drainSteering / followup queue → 重置步数继续
            │    ├─ 有工具调用：append assistant(tool_calls) 历史
            │    ├─ 直接执行 executeToolCall/finishToolCall（写 Tool Journal、结果治理、历史、事件）
            │    └─ 并行条件：整批 all isParallelReadOnly；否则串行
            ├─ catch: 给未完成 tool_call 补历史/Journal/tool_result 错误事件
            └─ finally: active.close / toolJournal.finish / appendEvent turn/end
```

### 1.2 旧 ID 与状态生产者/消费者

| 字段 | 旧生产者 | 旧消费者/依赖 |
|---|---|---|
| `turnId` | `server/turn-events.startTurnEvents`、`agent.runTurn` | Turn Journal、事件信封、SSE seq、历史统计 |
| `runId` | `agent.runTurn`：每模型步 `run-<step>-<seq>`（每轮重置） | 事件字段、Tool Journal、trace（runId 仅展示/诊断） |
| `stepId` | `agent.runTurn`：`step-<n>`（每模型步；工具事件复用模型步） | 事件字段、Tool Journal、trace、统计 |
| `callId` | 模型 `tool_calls[].id`；无 id 时占位 `call_<step>_<k>` | `tool_pending/tool_call/tool_result` 配对、Tool Journal 键、UI 时间线、trace、stats、narrator |
| `eventId`/`seq` | `server/turn-events.envelopeFor` | SSE 回放、会话事件读取、持久化 `events/<sid>.jsonl` |
| Tool Journal 状态 | `kernel/agent.mjs` | 恢复屏障、`tests/tool-execution-state.test.mjs`、Phase 1 compat |
| Turn Journal 状态 | `server/runner.mjs`（observe 旧事件） | `server/api.mjs`、`server/trace.mjs`、UI 恢复提示 |

兼容结论：旧 `callId` 必须继续作为模型/工具调用配对 ID（即新 Action 的 `providerCallId`）；不能把 Action UUID 写入旧 `callId`。旧 `step` 数字字段保留给 UI；新增规范 `stepId` 标识真实领域 Step。旧 `runId` 每步变化且每轮重置，新执行路径改为一次 Turn 一个 Primary Run 的规范 UUID，旧消费者只要求非空/前缀；需要 Trace 通过新增 `modelStepId` 与 `actionId` 关联。

## 2. 新模块与职责

```text
kernel/runtime/
  run-context.mjs           invocation-scoped RunContext（显式 Session/Turn/Run/权限/模型/runtime/signal/emitter）
  legacy-event-adapter.mjs  Runtime event → 旧 NDJSON/SSE 事件字段适配（不是 Event Store）
  agent-loop.mjs            单次模型生成（Model Generation Step）：流式解析/结构化 Action Requests
  action-executor.mjs       Action ID 生成、权限策略复核、工具执行、Tool Journal、Observation、取消/未知结果
  run-coordinator.mjs       Run/Step 生命周期、Agent Loop 与 Action Executor 编排、Observation 回填、Steering/Context/Budget、Run 终态
  run-context.mjs           另有显式 getSessionId 捕获、runtime 绑定
  agent.mjs (kernel/)       兼容薄入口：runTurn() 返回答案；保留原有 helper 导出
  main.mjs (kernel/)        常驻 Host 队列不变；移除 lastSessionId 全局变量，sessionId 由请求参数捕获
```

职责边界：

- **Run Coordinator**：唯一负责 Run 生命周期、Step 创建与 sequence 管理、调用 Agent Loop、拿到 Action Request 后交给 Action Executor、把 Observation 回填模型上下文、推进/停止循环、终态收尾。不实现模型协议/工具实现/Prompt 内容。
- **Agent Loop**：只做一次模型生成；输入显式包含 `run`、`model_generation` Step、messages、tools、llm、signal、事件回调；输出 `{ assistantMessage, text, reasoning, reasoningSummary, actionRequests, usage, finishReason, firstTokenAt }`。不执行工具、不写 Journal、不做权限授权、不创建 Step、不控制 Run。
- **Action Executor**：由 Coordinator 传入已创建的 Action Execution Step 与 Action Request；自己生成规范 `actionId`、保留 `providerCallId`、绑定 Run/Step，复核权限/规划白名单，执行工具，维护 Tool Journal 生命周期（先派发再执行、结果先持久化再宣布完成），把结果转换为 Observation；不请求模型、不推进循环、不修改权限。
- **RunContext**：每次 Run 一份独立对象，含 `memberId/sessionId/turnId/runId/taskId/permissionLevel/sessionMode/researchStage/executionContext/runtime/model/signal/emit/startedAt`；`getSessionId()` 捕获本上下文的 Session ID；不读取 `lastSessionId` 或其它全局变量。
- **Legacy Event Adapter**：把内部事件的 `providerCallId/actionId/observationId/stepId/runId` 适配到旧协议字段；`providerCallId` 映射旧 `callId`；旧 `step` 数字与旧消费者字段保留；不落盘、不承担 Event Store。

## 3. 真实执行路径

```text
runTurn(options)  [kernel/agent.mjs]
  └─ runCoordinator(options) [kernel/runtime/run-coordinator.mjs]
       ├─ createRun() / Transition Run created → running（一次 Turn 一个规范 UUID）
       ├─ createRunContext()（捕获 sessionId / runtime 绑定）
       ├─ LegacyEventAdapter.emit({type:'status', phase:'turn_start', runId})
       ├─ runtime = options.runtime ?? createRuntime(... getSessionId: context.getSessionId)
       ├─ refreshTools / isToolAllowedForMember / isPlanAllowed
       ├─ recoverToolJournals（恢复屏障）
       ├─ createToolJournal(turns/<sid>/tools/<turnId>.json)
       ├─ hooks.turn.started
       ├─ prepareActiveContext + composeSystemPrompt
       ├─ 构建 messages（system/history/user，withVision，用户消息先落盘）
       └─ for model step:
            ├─ drainSteering（回合边界）
            ├─ createStep(model_generation, sequence++) → pending → running
            ├─ hooks.beforeModelCall → enforceRequestBudget（Context Budget 强制门禁）
            ├─ AgentLoop.runModelGeneration
            │    ├─ streamChat → thinking/thinking_summary/text/usage/tool_pending
            │    └─ 返回 assistantMessage + actionRequests
            ├─ emit step_end / hooks.afterModelResponse / appendEvent step/end, step/text
            ├─ 完成 model_generation Step
            ├─ 无 Action：落 assistant 历史；drainSteering/followup 或 completed
            └─ 有 Action：
                 ├─ 落 assistant(tool_calls) 历史（参数已脱敏）
                 ├─ 每个 Action Request：
                 │    ├─ createStep(action_execution, sequence++)（pending）
                 │    ├─ ActionExecutor.createActionForRequest() → Action ID + providerCallId
                 │    └─ 记录 pending Action 关联（Run/Step/Action）
                 ├─ 本地重复/连续工具策略检查
                 ├─ 为每个 Action 发 tool_call 事件/日志（保留旧 callId、新增 actionId/stepId）
                 ├─ 整批 all isParallelReadOnly → Promise.allSettled(dispatch) 后按原序 finalize
                 │   否则串行 dispatch → finalize
                 ├─ dispatch: 权限/参数/规划复核 →（不通过不派发）→ beforeToolCall →
                 │    Action authorized/dispatching/dispatched，Journal dispatching/dispatched → tool.execute
                 ├─ finalize: 结果脱敏/分类治理/图片落盘 → Observation → Journal result_received
                 │    → Coordinator 回调写历史/tool 消息 → Journal result_persisted →
                 │    Action succeeded/failed_confirmed → tool_result 事件/日志/afterToolResult
                 └─ 回填 Observation 后继续下一个 model_generation Step
       ├─ 异常/取消：给未回填调用补 tool 历史与 Journal 状态，生成 Observation/工具错误事件，
       │    更新 Action/Step/Run 状态，hooks.turn.failed 后原错误上抛
       └─ 成功：Run completed；hooks.turn.completed；emit final；返回详细结果
```

单 Session/单委员队列语义未变：`kernel/main.mjs` 仍串行处理一行一请求；不同 Session 仍排队；停止/取消排队仍工作；Host Generation/Drain 仍在 `server/runner.mjs` 未变。

## 4. Run / Step / Action / Observation 生命周期

- **Run**：每次 Turn 创建一次 `run-<uuid>`（phase1 ID 规则），`created → running → completed/failed/cancelled`；模型重试/工具循环不创建新 Run；`taskId` 默认 null（普通对话不创建 Task）。
- **Step**：
  - 每次模型生成新建 `model_generation` Step，`sequence` 在 Run 内递增。
  - 每个工具调用新建独立 `action_execution` Step（不把一批工具塞进同一个 Step），同样占用递增 `sequence`。
  - Step 初始 `pending`；模型生成开始转 `running`，结束 `completed`；Action Step 真正派发时转 `running`，校验拒绝 `skipped`，执行完成/失败/取消分别 `completed/failed/cancelled`。
- **Action**：每个工具调用独立 `actionId = action-<uuid>`，保留模型调用 ID 为 `providerCallId`，绑定 `runId`/Action Step `stepId`；状态按 Phase 1 合同：`proposed → authorized → dispatching → dispatched → succeeded/failed_confirmed`；校验/权限/预派发拒绝为 `not_dispatched`；已派发后取消/未知为 `outcome_unknown`（不自动重派发）。
- **Observation**：每个工具结果/错误/未知结果创建独立 `obs-<uuid>`：
  - 正常结果 `action_result`，工具执行错误或预派发校验/权限错误 `execution_error`，已派发但未确认取消 `unknown_outcome`；
  - 关联 `runId`、`actionId`、`stepId`；
  - `payload` 保存状态、工具名、治理后的完整文本（超长时含显式 `fullResultFile` 指针，不是静默截断）、字节数、耗时、图片元数据、`historyPersisted`；`metadata` 保存 `providerCallId/modelStepId`。

## 5. Agent Loop 与 Run Coordinator 职责边界（验收口径）

| 能力 | Agent Loop | Run Coordinator | Action Executor |
|---|---|---|---|
| 调用模型/解析流 | 是 | 否 | 否 |
| 权限过滤/规划白名单 | 否 | 初次工具清单筛选 | 执行前复核拒绝 |
| 执行工具 | 否 | 否 | 是 |
| Tool Journal | 否 | 创建/恢复屏障/终态清理 | 派发/结果/取消状态写入 |
| Step/Action/Observation 创建 | 否 | Step 生命周期/Action 请求绑定 | Action ID/状态与 Observation 创建 |
| 结果回填模型上下文 | 否 | 是（onObservationReady） | 返回 Observation/toolMessage |
| Steering/followup/预算/上下文 | 否 | 是 | 否 |
| Run 终态/取消/失败传播 | 否 | 是 | 传播工具取消/错误 |

## 6. Tool Journal 兼容与映射

- 仍使用 `turns/<sid>/tools/<turnId>.json`，恢复屏障 `recoverToolJournals` 行为不变；状态机不变：`prepared → dispatching → dispatched → result_received → result_persisted`，未派发 `not_dispatched/failed_confirmed`，取消/未知 `cancel_requested/outcome_unknown`。
- 新日志条目新增 `actionId`、`providerCallId`、`modelStepId`、`observationId`、`actionState`；旧键仍为模型调用 ID（`callId`/`providerCallId`）。旧日志没有这些字段仍可正常恢复与读取。
- 本次不迁移历史 Tool Journal；不把 `outcome_unknown` 自动重试；恢复屏障先于模型请求；`result_received` 时历史落盘失败保留日志供下轮恢复。
- Phase 1 兼容映射保留：`parseLegacyToolJournal` 对旧条目继续按表映射（含 `failed_confirmed → failed_confirmed`）。新日志同时保存 `actionState` 时优先采用精确 Action 状态（例如预派发参数/权限拒绝：Action `not_dispatched`，旧 Tool Journal 仍落 `failed_confirmed` 以保持旧恢复语义）。这属于执行层精度补充，未改变旧 Tool Journal 状态或恢复规则。

## 7. 旧事件与 UI 兼容方案

- `LegacyEventAdapter` 保留旧 NDJSON/SSE 事件类型与字段：`status/text/thinking/thinking_summary/tool_pending/tool_call/tool_result/steer_applied/followup_started/final`；旧消费者继续收到 `callId/tool/input/result/status/ms/bytes/turnId/runId/stepId/step` 等。
- 旧 `callId` 始终等于 `providerCallId`（模型原始工具调用 ID）；Action ID 只在新字段 `actionId`，Observation ID 在 `observationId`；没有 provider ID 时旧 `callId` 为 `null`，绝不拿 `actionId` 填充。
- `runId` 改为 Turn 内统一规范 UUID（`run-<uuid>`）；`stepId` 为领域 Step UUID（`step-<uuid>`）；旧 UI 依赖的数字 `step`（模型步号）继续保留；`modelStepId` 可区分 tool 事件所属的模型生成 Step。
- 新事件仍走 `server/turn-events.envelopeFor` 与原 `events/<sid>.jsonl` 持久化流程；不修改 v1 信封版本、不改写旧事件文件、不创建 Event Store。
- `server/runner.mjs` 的 Turn Journal observe、trace、stats、narrator 等旧读取侧无需迁移字段即可继续工作；旧测试覆盖事件配对/时间线/统计全部通过。

## 8. 保留的能力与边界

保留并回归：Prompt Composer、Context Manager（压缩/分支/pin/恢复）、Context Budget 请求前门禁、附件/图片/多模态、reasoning/thinking_summary/usage、Steering/followup、权限四档/规划白名单/browser.launch 受控例外、MCP 工具刷新/Schema/多工作区一致性、Tool Journal 安全顺序/恢复屏障、Hooks、取消、Session 原文历史、Conversation Branch、Host Generation/Drain、Gateway 模型策略、Chrome-only/共享 Profile 约束。

显式不做（Phase 3+）：Event Store/Event Sourcing、Checkpoint Store、完整 Run Resume、Session Actor、跨 Session 并发、Child Run/Subagent、通用 Approval/Interruption、Context/Model Client 全面重写、Goal/Strategy/Plan 重写、面板全面改版、MCP/Skills/Rules 资产重构、agent-toolkit 内部重构、新依赖/SQLite/Vector DB、全局超时/步数/重复上限。

## 9. 测试入口

```bash
npm test
npm run ui:check   # 只有共享 Chrome CDP 127.0.0.1:9235 已运行时可连接；否则明确报未完成
```

新增 Phase 2 测试：`tests/phase2-run-context-agent-loop.test.mjs`、`tests/phase2-action-executor.test.mjs`、`tests/phase2-coordinator-runtime.test.mjs`、`tests/phase2-legacy-adapter.test.mjs`；同时回归 Phase 1 `tests/domain-*.test.mjs` 与全部既有 477 项测试。
