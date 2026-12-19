# Phase 4：Session Actor、有界并发 Scheduler、Invocation Context、Runtime Pool/Lease 与 Run Ownership / Recovery Bootstrap

基线：Phase 3 `5ae55ee5cf5a54c83b3e76877b7396114af11ba7`。本阶段只实施 Session 隔离调度与恢复准入，不进入 Phase 5（无 Child Run/Subagent、通用 Approval UI、Workflow Graph、新数据库/框架）。

## 1. 修改前架构审计

审计文件：`kernel/main.mjs`、`kernel/runtime/{run-context,run-coordinator,action-executor,run-persistence,run-recovery,event-store,checkpoint-store,legacy-event-adapter}.mjs`、`kernel/mcp/manager.mjs`、`kernel/tools/index.mjs`、`server/{runner,runtime,api}.mjs`、`kernel/{lockfile,execution-context}.mjs` 及相关测试。

审计确认的现状与真实问题：

1. `kernel/main.mjs --serve` 使用单一 `current`、单一共享 `runtime`（`runtimeFor` 缓存）、全局 Promise 队列与 `queuedSessions/canceledSessions`，所有 Session 在一个 Host 内全局串行。
2. `runtimeFor()` 创建 Runtime 时闭包捕获 `emitTurn` 与 `getSessionId: () => sessionId`。复用旧 Runtime 时，MCP 状态/refresh 事件会发给旧请求的 emitter，Host 内置工具（remember/goal 等 fallback getter）可能拿到旧 Session ID。这是 Phase 4 的 **P0** 问题。
3. `createRuntime()` 中 `createHostTools` 捕获 `executionContext`；MCP Client 的 pending 以 request id 分发、取消按单次 signal、重连单飞（`ensureOpen` single-flight），在同静态配置下可并发共享，但不同 executionContext/Workspace 不得共享。
4. Host 崩溃后新 Host 若直接 `recoverAllRuns()` 会误恢复旧 Host 仍存活并在完成中的 Run；Phase 3 只有显式恢复 API，没有 Owner 识别、启动恢复屏障或排队 Run 的持久化。
5. `server/runner.mjs` 已具备每委员常驻 Host、`host.pending` 请求路由、Host Generation/Drain（旧 generation 标 draining 不 kill）、同 Session 运行中拒绝、`running/queued` 视图。这些能力保留并由 Host 侧新调度真正承接并发。
6. 旧协议中 `emit({ id, ...event })` 会被事件自己携带的 `id`（如 `followup_started` 队列项 id）覆盖，runner 按 `event.id` 找 pending 会丢事件；必须在不删旧字段的前提下引入外层 `requestId` 路由。

## 2. 目标与退出标准

- 一个 Session 一个 `SessionActor`，内部严格 FIFO、同时最多一个主 Run；不同 Session 在有界槽位内真正并行。
- 每次请求/排队项/恢复任务有独立 Invocation Context，Runtime 不捕获动态 Session/emitter。
- Runtime Pool + Lease 显式引用计数；同静态配置复用 MCP 连接，不兼容 executionContext 不共享；一个 Session 结束不关闭其他活跃 Session 的资源。
- Run Owner 以独立 `owner.json` + 文件锁 + PID 存活判定（不使用固定 TTL）；Host Generation/Drain 下旧 Host 存活则新 Host 跳过其 Run。
- 请求准入即写 `run/created` + `run/queued`；崩溃后 queued Run 重新进入 Scheduler，running+Owner 死走 Phase 3 `recoverRun`；未知副作用保持 `waiting outcome_reconciliation` 阻断。
- 保持 Session JSONL、Conversation、Context State、Goal/Strategy/Plan、Tool Journal、Turn Journal、Run Event Log、Checkpoint、Legacy Event Adapter、四档权限、Gateway 策略与旧 UI 事件字段。

## 3. 模块职责与调用关系

```text
Member Host process (kernel/main.mjs --serve)
  └─ serveHost() / kernel/runtime/host-service.mjs
       ├─ Request Admission（stdin 请求；stop 不进 FIFO，立即路由）
       ├─ runtime/run-admission.mjs
       │    ├─ admitRun(): owner claim → run/created → run/queued
       │    ├─ cancelQueuedRun(): run/cancelled + release owner
       │    └─ failQueuedRun(): setup 失败持久化 run/failed
       ├─ runtime/session-actor.mjs
       │    └─ 每 Session：FIFO mailbox / active Run / AbortController / 取消排队 / idle
       ├─ runtime/scheduler.mjs
       │    └─ 有界槽位（默认 2，可配 1..N）+ 跨 Actor Round-Robin 公平
       ├─ runtime/runtime-pool.mjs
       │    └─ 静态配置 key / 引用计数 Lease / 动态 getSessionId+emit（AsyncLocalStorage）/ retire/close
       ├─ runtime/run-owner.mjs
       │    └─ owner.json + .lock：claim / inspect / release / PID 存活
       ├─ runtime/recovery-bootstrap.mjs
       │    └─ 启动/周期扫描：Owner 判定 → queued 重排 / running dead recover / interrupted 恢复
       └─ runtime/run-context.mjs（新增 InvocationContext + runWithInvocationContext）
            └─ RunCoordinator（Phase 3 持久化体系原样复用）
```

`kernel/main.mjs` 只保留 CLI 解析、单次执行路径与常驻模式参数/模型/隧道装配，不再持有 `current/runtimeFor/全局 queue`。

### 3.1 SessionActor 状态

- Mailbox 项：`{requestId, eventId, sessionId, kind:'turn'|'queued'|'resume', ready, canceled, admittedRun?, request, runId, recovery}`。
- 准入项先以 `ready:false` 入队，同 Session 的准入链串行、文件写入完成后再 `markReady()`；队首未就绪时不允许越队执行后面的请求（严格 FIFO）。
- `active`：唯一活跃 Run（含 `AbortController`、promise、runId）。`tryStart()` 仅在无 active 且队首 ready 时启动；`cancelQueued()` 立即从 mailbox 移除并回调；`cancelActive()` 只 abort 本 Actor 的 Controller；错误在 Actor 边界捕获，不破坏其他 Actor，且本 Actor 后续请求继续。
- 取消操作：`stop({requestId})` 匹配 active→abort / 匹配 queued→cancel；`stop({sessionId})` 只作用于目标 Actor，有 active 停 active，否则取消其排队项；不同 Session 不匹配返回 none。

### 3.2 Scheduler 状态与算法

- 配置：`maxConcurrentSessions`（`MY_AGENT_MAX_CONCURRENT_SESSIONS` 或 createHostService 参数）；默认 `2`，可配 `1`。这是 Session 并发槽位，不是步数/超时/调用次数限制。
- `activeRuns` Map 记录已启动 Actor 句柄；每槽位仅启动一个 Actor 的队首项。
- 选择算法：维护 actor 环形顺序与 `cursor`，每次从上一个启动位置之后寻找可运行 Actor（Round-Robin）；有空槽位时持续填充；任一 Actor 结束立即释放槽位并 pump 下一个。持续提交的单个 Session 不会连续占满多个槽位饿死其他 Actor。
- `waitForIdle()` 用于 Host close 的优雅排水（等待 active 与 mailbox 清空）；Host 不因 stdin 关闭强杀在途副作用工具。

### 3.3 Invocation Context 与 Runtime Pool

`kernel/runtime/run-context.mjs` 演进：

```js
createRunContext({ memberId, sessionId, turnId, runId, taskId, requestId, permissionLevel,
  sessionMode, researchStage, executionContext, runtime, model, signal, emit, startedAt, member, memberDir })
createInvocationContext({ ...相同身份/动态字段, emit, signal, runtime? })
runWithInvocationContext(context, fn)  // AsyncLocalStorage；退出自动恢复上层作用域
currentInvocationContext() / currentInvocationSessionId()
```

- `AsyncLocalStorage` 只承载本次异步调用链的显式 Invocation Context，不读取可变全局 `current`/`lastSessionId`。
- `runtimeConfigKey()` 包含：源码指纹、memberId、memberDir、root、profile、mcp、mcpServers、workshop/workspaces/writeRoot(s)/workspace/cwd、executionContext。静态配置相同可共享；executionContext/Workspace 不同 key 不同。
- `RuntimePool.acquire()` 单飞创建；同 key 并发 acquire 共享同一 Runtime；`lease.runtime` + `lease.release()` 引用计数。动态 `emit`/`getSessionId` 在每次调用时读取 `currentInvocationContext()`，创建后也可安全复用。
- 新配置/其他 key 会使同委员旧条目 `retired`；旧条目仍有活跃 lease 时不 close，最后一个 lease 释放才 close；池 `dispose()` 对有活跃 lease 的条目延迟到 release 关闭。
- 审计结论：MCP Client 的 pending 请求映射、取消与重连单飞支持并发共享；`createHostTools` 的 executionContext 是静态闭包，故放入 key 隔离。`ActionExecutor` 每次工具执行显式传 `ctx.sessionId/memberDir/runId/actionId/stepId/signal`，Host 工具优先使用 `ctx`，fallback 才用动态 getter。

### 3.4 Run Owner 与 Recovery Bootstrap

`owner.json`（`runs/<sessionId>/<runId>/owner.json`，`RUN_OWNER_VERSION=1`）：

```json
{
  "v": 1, "ownerId": "owner-<pid>-<gen>-<rand>", "hostId": "host-...",
  "generationId": 1, "pid": 1234, "memberId": "m-...",
  "hostInstanceId": "uuid", "startedAt": "...", "processStartedAt": "...",
  "claimedAt": "...", "heartbeatAt": "...", "releasedAt": null,
  "previousOwner": { "ownerId": "...", "pid": 5678, "generationId": 0, "releasedAt": null }
}
```

- `inspectRunOwnership()` 结果状态：`alive`（PID 存活且未 released）、`dead`（PID 不存在）、`released`、`missing`、`invalid`（损坏/版本不合法）。
- `claimRunOwnership()` 在 `owner.json.lock` 文件锁内：同 owner 续期；已有存活 Owner 阻断 `OWNER_ALIVE`；死亡/released 且允许 takeover 才原子替换并写 `previousOwner/takeoverReason`；缺失仅 `allowCreate`（准入）可创建；损坏阻断 `OWNER_FILE_CORRUPT`，绝不覆盖。
- 不采用固定 TTL 判定失效；`heartbeatAt` 仅作诊断，不参与回收判定。
- `bootstrapRecovery()`（启动屏障 + 后续周期 750ms 重判）：

| Run 状态 | Owner 状态 | 动作 |
|---|---|---|
| completed/failed/cancelled | 任意 | 跳过（不重复执行） |
| 任意非终态 | alive | 跳过，不恢复、不写事件 |
| 任意非终态 | missing/invalid | 默认跳过并诊断，不调用 recoverRun |
| queued | dead/released | claim 接管 → 保持 queued 事件状态，直接作为 `kind:'queued'` 重新进入 Scheduler（原 Run ID/请求/附件） |
| running/created/cancelling | dead/released | claim → `recoverRun`：安全可恢复→`interrupted` 入恢复队列(resume)；未知副作用→`waiting outcome_reconciliation` 保持阻断；其他 blocked 诊断并释放 |
| interrupted | dead/released | claim → `recoverRun` 校验 → 可恢复入恢复队列 |
| waiting | 任意 | 阻断状态；`outcome_reconciliation` 保留等待人工，不自动重派发 |

- 日志尾部损坏：仅失效 Owner 才允许进入 `recoverRun` 备份修复；中间损坏 `blocked` 且不改原文件；存活 Owner 的损坏 Run 完全不碰。
- 扫描顺序按请求 `admissionOrder/admittedAt`（损坏日志用 mtime 兜底），保证同一 Session 的 queued/resume 恢复重排保持原 FIFO。
- 启动屏障：新请求准入前 `await startupBarrier`；启动恢复失败记录诊断但不让 Host 失去服务。周期扫描允许首次扫描因旧 Owner 存活跳过后，在旧 Host 真正死亡时重新接管。

### 3.5 Queued Run 持久化

`admitRun()` 在请求进入 Scheduler 前落盘：

1. `run/created`：`run`（created） + `request`：`{ text, mode, researchStage, attachments, attachmentCount, clientRequestId, submissionId, admittedAt, admissionOrder }` + `owner` 身份指针。
2. `run/queued`：Run `created→queued`。
3. 调度开始：Coordinator 接收 `admittedRun`，直接 `queued→running` 写 `run/started`，不重复创建 Run。
4. 取消排队：`run/cancelled`；setup 失败（成员/模型/Runtime 初始化）：`run/failed`；均释放 Owner。
5. 附件引用完整保存在事件 payload 中（沿用 server 上传文件 URL 引用机制，不依赖内存队列）。

## 4. 事件与兼容性变化

- 没有新增 Domain Event 类型；复用 Phase 1/3 的 `run/created|queued|started|cancelled|failed|...` 与 `recovery/applied`。
- `run/created.payload.request` 增加 `attachments/admittedAt/admissionOrder/clientRequestId/submissionId`；`run/created.payload.owner` 记录 Owner 身份指针（owner.json 是所有权权威，事件仅是快照引用）。旧消费者忽略新增字段。
- 旧 Session JSONL、Conversation Branch、Context State、Goal/Strategy/Plan、Turn Journal、Tool Journal、Legacy Event Envelope v1、`events/<sid>.jsonl` 全部原格式；无迁移。
- 常驻 stdio 协议：Host 输出事件新增外层 `requestId`，保留事件原有 `id` 字段（例如 `followup_started` 的队列项 `id`）；普通事件 `id` 仍为请求 id。`server/runner.mjs` 路由改为 `event.requestId ?? event.id`，兼容旧 Host 只给 `id` 的输出。
- `spawnHost()` 注入 `MY_AGENT_HOST_GENERATION`、`MY_AGENT_HOST_ID`，并透传 `MY_AGENT_MAX_CONCURRENT_SESSIONS`；Host 用它们创建 Owner；旧环境缺省 generation=0。
- 不做 Phase 5：无 Child Run/Subagent、通用 Approval UI、新数据库、框架迁移。

## 5. 新增测试（23 项）与崩溃注入

- `tests/phase4-session-actor-scheduler.test.mjs`（4）：同 Session FIFO/单活跃、排队取消只取消指定项、活跃取消隔离、Actor 错误隔离、有界并发 1/2 + 三 Session 公平轮转。
- `tests/phase4-runtime-context-pool.test.mjs`（3）：Invocation Context 并发隔离、RuntimePool 共享/动态 getter/emit、引用计数/退休/关闭、真实 createRuntime 下 remember/goal 按当前 Session、executionContext 不同 key 隔离。
- `tests/phase4-host-service.test.mjs`（3）：三 Session 有界并发与上下文/历史/Run/executionContext 不串、同 Session FIFO + 排队取消 + 活跃取消隔离 + 附件持久化、Steering/Follow-up 按 Session 路由不串。
- `tests/phase4-recovery-bootstrap.test.mjs`（8）：Owner PID/接管/损坏阻断、queued 恢复、alive 跳过、dead running 恢复、未知副作用 outcome_unknown/waiting 阻断、interrupted 恢复、History 幂等、尾部修复/中间损坏/存活不碰、Checkpoint 校验失败不采用 + Projection 重建、queued 取消持久化。
- `tests/phase4-host-recovery-crash.test.mjs`（3，真实子进程 SIGKILL + 真实文件系统）：running+queued 同 Session FIFO 接管恢复（原 Run ID/旧 failed Step/新 Step/历史不重复）、工具真实副作用后 SIGKILL 阻断不重派发、启动跳过存活 Owner 后周期重判旧 Host 死亡并恢复。
- `tests/phase4-host-generation-drain.test.mjs`（2，server/runner 真实 Host）：旧 Host 活跃 Run 正常完成 + 新 Generation 不误恢复 + 新请求新代执行 + 资源回收；旧 Host SIGKILL 后新 Host 恢复原 Run（原 Run ID/失败 Step/历史）。
- 既有测试适配：`phase2-run-context-agent-loop` 断言改为验证 Host 委托 `serveHost` 且 Runtime Pool 使用 Invocation Context；`server-small-fixes` 源码指纹断言改到 Runtime Pool 的 `readCodeFingerprint()`。

## 6. 已知限制

- Host 侧并发由每个委员常驻 kernel Host 内部 Scheduler 实现；`server/runner` 仍维持同 Session 运行中拒绝（避免与 API 层 steer/followup 重复入队）与跨 Session 多 pending 并发。直接 stdio 协议支持同 Session FIFO 排队。
- 恢复后的 Run 若原 HTTP 流请求已因 Host 崩溃结束，恢复完成写入 Session History 与 Run Event Log，但不重放旧 HTTP/SSE 流给原客户端（旧 UI 通过会话历史/状态刷新看到结果）。
- 等待 `outcome_reconciliation` 的 Run 保持阻断，不提供通用 Approval/核实 UI（属于后续 Phase）；人工核实接口沿用 Phase 3 Tool Journal 机制。
- Owner 存活判定基于本机 PID + 文件锁接管；跨机器/容器不可用（本机 Windows 优先范围）。
- Runtime Pool 不提供固定 TTL 回收；连接随 Host close 或配置变更且引用归零时关闭。
