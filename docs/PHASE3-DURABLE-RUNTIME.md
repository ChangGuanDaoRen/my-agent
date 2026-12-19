# Phase 3：Durable Run Runtime（Event Store / Checkpoint / Crash Recovery / Safe Resume）

> 基线：Phase 2 `f6b50b8`。本阶段只建立可靠持久化执行机制，未进入 Phase 4（无 Session Actor、跨 Session 并发、Child Run/Subagent、通用 Approval/Interrupt UI、新数据库/框架）。

## 1. 实施前审计结论

- Phase 1 Domain Event 合同（`kernel/domain/events.mjs`，`schemaVersion=1`）具备 eventId/sequence/occurredAt/memberId/sessionId/turnId/runId/stepId/actionId/observationId/providerCallId/correlationId/causationId/payload，可直接作为 Event Log 事件信封；`callId` 只能映射 `providerCallId`，不能变成 `actionId`。
- Run/Step/Action/Observation 全量快照进入事件 payload，Projection 为纯函数重建；Tool Journal（`turns/<sid>/tools/<turnId>.json`）仍是工具派发/结果安全证据；Turn Journal 是旧 UI 视图，不升级为 Run 事实来源。
- Phase 2 Coordinator 初始化/上下文/Prompt 准备在循环 try/catch 之外，第二次崩溃可能留下未收尾 Run；本阶段把整个生命周期纳入统一异常收尾。
- Session History 追加原先无幂等去重（工具结果可能重复；恢复/补写需要按 `tool_call_id`（模型 providerCallId）去重）。
- Tool Journal 在派发后普通异常被默认记为 `failed_confirmed`，不能区分副作用工具结果未知；本阶段引入确定性分类与 `outcome_unknown` 默认。
- 旧 `events/<sid>.jsonl`（Legacy Envelope v1）继续服务旧 UI；新 Run Event Log 位于独立目录，不重写旧文件；Context State/Conversation/Session JSONL/Goal 等保持原格式。

## 2. 存储结构与职责

```text
memberDir/
  kernel/<sessionId>.jsonl                          Session History（原始消息，只追加；补写幂等）
  sessions/<sessionId>.conversation.json            Conversation Line 投影
  kernel/context/<sessionId>.json                   Context State（压缩/分支/pin）
  turns/<sessionId>/<turnId>.json                   Turn Journal（旧 UI 生命周期记录）
  turns/<sessionId>/tools/<turnId>.json             Tool Journal（派发/结果安全证据）
  events/<sessionId>.jsonl                          Legacy Event Envelope v1（旧 UI 回放）
  runs/<sessionId>/<runId>/events.jsonl             Run Event Log（唯一 Run 事实来源）
  runs/<sessionId>/<runId>/projection.json          Run Projection 缓存（可删除/重建）
  runs/<sessionId>/<runId>/checkpoints/<id>.json    Checkpoint 快照（原子写、sha256）
```

模块：

- `kernel/runtime/fs-atomic.mjs`：临时文件→完整写入→fsync→rename 原子写；失败清理 tmp 且保留原文件。
- `kernel/runtime/event-store.mjs`：每 Run JSONL 事件存储、文件锁串行追加、序号/id 幂等、尾部修复、损坏分类。
- `kernel/runtime/run-projection.mjs`：纯函数 Reducer、Projection 重建/校验/缓存读写。
- `kernel/runtime/run-persistence.mjs`：Coordinator/ActionExecutor 的 Run 事件与 Projection 缓存封装；同 Run 追加串行化。
- `kernel/runtime/checkpoint-store.mjs`：完整上下文快照构建/脱敏/原子写/读取校验/最新有效 Checkpoint 选择。
- `kernel/runtime/run-recovery.mjs`：非终态 Run 扫描、Event Log 修复、Projection 重建、Checkpoint 校验、Tool Journal 协调、Run 恢复与 `resumeRun`。

## 3. Event Store 数据结构与语义

事件 = Phase 1 Domain Event（`schemaVersion=1`），字段：

```json
{
  "eventId": "evt-<uuid>",
  "schemaVersion": 1,
  "sequence": 1,
  "occurredAt": "2026-12-19T09:00:00.000Z",
  "type": "action/result_persisted",
  "memberId": "central-委员id",
  "sessionId": "s-...",
  "turnId": "turn-...",
  "taskId": null,
  "runId": "run-<uuid>",
  "stepId": "step-<uuid>",
  "actionId": "action-<uuid>",
  "observationId": "obs-<uuid>",
  "providerCallId": "call_model_id",
  "correlationId": null,
  "causationId": null,
  "payload": { "action": { } }
}
```

规则：

- `appendRunEvent` 在 `events.jsonl.lock` 文件锁内读取现有日志、校验尾部、分配/检查 sequence；同 Run 并发追加安全。
- 单事件一行 JSON + 换行；使用 `writeSync` 完整写完后 `fsync`；fsync 失败不得返回成功。
- `sequence` 从 1 严格递增；调用方可提供预期 sequence，否则自动 `last+1`；不连续/冲突拒绝。
- 相同 `eventId` 且规范化内容一致 → 幂等返回已有事件；内容不同 → `EVENT_ID_CONFLICT`。
- 读取分类：缺失返回空（append 可从 1 开始）；尾部无换行/末尾坏行 `EVENT_LOG_CORRUPT_TAIL`；中间坏行/序号重复/跳号 `EVENT_LOG_CORRUPT`/`EVENT_SEQUENCE_*`；未知 schemaVersion 明确 `DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION`。
- 不静默跳过损坏行、不覆盖损坏文件；尾部修复 `repairRunEventLogTail` 先写入独立 `.corrupt-tail-*.bak` 备份并 fsync，再截断到最后完整换行处并 fsync，中间损坏拒绝修复。

事件类型（全部由 Reducer 校验状态转换/shape）：

```text
run/created, run/queued, run/started, run/waiting, run/interrupted, run/resumed,
run/cancelling, run/completed, run/failed, run/cancelled
step/created, step/started, step/completed, step/failed, step/cancelled, step/skipped
model/generation_completed
action/proposed, action/dispatch_started, action/dispatched, action/not_dispatched,
action/outcome_unknown, action/result_persisted
observation/recorded
checkpoint/created
recovery/applied
```

不记录 token 级/thinking/text 增量；这些仍通过 Legacy Event Adapter 实时输出，不进入 Run Event Log。

## 4. Run Projection

`projection.json` 包装 `{v, runId, savedAt, lastEventSequence, lastEventId, projection}`；`projection` 至少包含：

- `run` 完整实体、`status`/`waitingReason`、`memberId`/`sessionId`/`turnId`/`taskId`
- `steps`/`stepOrder`、`actions`/`actionOrder`、`observations`/`observationOrder`
- `generations` 元数据
- `activeStepIds`/`activeStepId`
- `pendingActions`（未终结 Action）
- `pendingReconciliation`（`outcome_unknown` Action）
- `checkpoints`/`lastCheckpoint`、`recoveries`
- `lastEventSequence`/`lastEventId`

Reducer 严格检查事件序号、Run/Step/Action 状态机、身份一致性、Observation 引用、Checkpoint eventSequence（必须 ≤ 其前序事件）。Projection 可仅从事件日志重建；`projection.json` 损坏/缺失/落后时自动重建并尽量写回，日志损坏时绝不当作空 log 覆盖。`projection.json` 仅在关键边界/显式写入时更新缓存（事件日志每事件 fsync），减少重复落盘。

## 5. Checkpoint 数据结构

```json
{
  "v": 1,
  "kind": "run-checkpoint",
  "checkpointId": "checkpoint-<uuid>",
  "runId": "run-<uuid>",
  "memberId": "...",
  "sessionId": "...",
  "turnId": "...",
  "snapshotVersion": 1,
  "checkpointSequence": 1,
  "eventSequence": 12,
  "createdAt": "...",
  "sha256": "<sha256 of canonical snapshot>",
  "snapshot": {
    "checkpointId": "...",
    "eventSequence": 12,
    "run": { },
    "memberId": "...", "sessionId": "...", "turnId": "...", "taskId": null, "task": null,
    "reason": "before_model | before_actions | before_completion | ...",
    "lineId": "main", "activeLineId": "main",
    "steps": [ ], "actions": [ ], "observations": [ ],
    "nextStepSequence": 3,
    "messages": [ /* 完整工作消息上下文：system/history/user/assistant/tool；不静默截断 */ ],
    "historyCursor": { "sessionMessageCount": 4, "messageCount": 7, "lineId": "main" },
    "promptFingerprints": { "promptFingerprint": "...", "composerVersion": "...", "systemChars": 0, "systemSha256": "...", "toolSchemaHashes": { "read": "..." } },
    "toolJournalRefs": [ { "turnId": "...", "file": "turns/.../tools/....json", "callIds": ["call_..."] } ],
    "executionParams": { "lineId": "main", "taskId": null, "sessionMode": "normal", "researchStage": null, "permissionLevel": "user" },
    "sessionMode": "normal", "researchStage": null, "permissionLevel": "user",
    "model": { "model": "fake", "provider": "...", "baseUrl": "...", "contextWindow": 128000, "maxTokens": 256 },
    "resumeInfo": { "kind": "model_loop | before_completion", "answer": "..." }
  }
}
```

- 写入：临时文件→完整写→fsync→rename；rename/fsync 失败清理 tmp 且保留旧文件。
- 完整性：`sha256` 覆盖规范化 snapshot；损坏/截断/校验和失败/未知版本拒绝。
- 秘密：递归敏感键（apiKey/token/password/cookie/secret/authorization 等）替换 `[redacted]`，字符串经 `redactSensitiveText`；不包含 llm apiKey；消息/工具结果仅脱敏秘密，不为体积截断。
- Checkpoint 写入顺序：先写快照文件，再追加 `checkpoint/created` 事件；仅被 Event Log 引用且 eventSequence 与快照一致、状态与事件重放一致的有效。临时文件、孤立快照、校验失败/版本不兼容快照只进诊断，不采用。
- 安全边界：`before_model`（用户消息已持久化）、`before_actions`（Action proposed 已持久化，工具未派发）、`before_completion`（最终回答历史已落盘，Run completed 前）。

## 6. Tool Journal 与 Event Store 协调 / 确定性分类

派发成功路径顺序：

1. `action/proposed` 事件（Coordinator）。
2. Tool Journal `prepared`（记录 Action/providerCallId/step/run）。
3. `step/started`（action_execution）→ Action authorized→dispatching。
4. `action/dispatch_started` 事件。
5. Tool Journal `dispatching`。
6. Tool Journal `dispatched` → Action dispatched。
7. `action/dispatched` 事件。
8. 调用 `tool.execute`。
9. 返回后 Tool Journal `result_received`（保存脱敏治理后的 `resultMessage`、摘要、`observation` 快照）。
10. `observation/recorded` 事件。
11. Session History 幂等追加（按 `tool_call_id` = providerCallId 去重）。
12. Action → succeeded / failed_confirmed；Tool Journal `result_persisted`。
13. `action/result_persisted` 事件。
14. 旧 UI `tool_result` / Legacy 事件与历史诊断。

异常确定性分类：

- `not_dispatched`：参数/权限/工具不存在或派发前取消等确认未派发。
- `failed_confirmed`：只读合同工具（Host 只读白名单或显式 `readOnlyContract/sideEffect:'none'`）普通异常，或错误对象带明确无副作用证据（`noSideEffect/sideEffectProvenNone/sideEffect:'none'`）；以及确认失败的旧预派发错误日志。
- `outcome_unknown`：Abort、已派发后可能产生副作用工具的普通异常（网络/连接/超时/未知错误默认）、已进入 dispatching 但无法确认；绝不自动重新派发。
- `succeeded`：结果确认并完成历史/Journal 持久化。

旧 Tool Journal 兼容：保留原状态枚举与 `callId` 键；新字段 `actionId/providerCallId/modelStepId/observationId/actionState`；旧条目缺字段仍可恢复；预派发拒绝可同时保留旧 `failed_confirmed` 与精确 `actionState: not_dispatched`。

## 7. Recovery 与 Resume 流程

```text
scanRuns / recoverAllRuns
  ├─ inspect events.jsonl（尾部损坏先备份截断；中间损坏/未知版本 blocked）
  ├─ 纯函数重建 Projection（必要时写回 projection.json）
  ├─ loadLatestCheckpoint（无效/版本不兼容/孤立忽略并记录诊断；状态对比事件重放一致）
  ├─ classify Tool Journal 条目（按 runId/actionId/providerCallId 匹配所有 turn 日志）
  │     prepared/not_dispatched → 安全关闭 not_dispatched/failed_confirmed（保留原 Action/providerCallId）
  │     result_received → 幂等补历史 → 升 result_persisted → 补 Observation/Action 终态事件
  │     result_persisted → 只校验/补历史与缺失事件，不重新执行
  │     dispatching/dispatched/cancel_requested/outcome_unknown →
  │         保留原 Journal 状态/priorState，Action outcome_unknown + Observation unknown_outcome，
  │         Run waiting(waitingReason=outcome_reconciliation)，不写假结果，恢复接口 blocked
  ├─ 安全情况关闭残留 Step，Run → interrupted（或 cancelling → cancelled）
  ├─ 追加 recovery/applied（含诊断、尾部修复、协调摘要）
  └─ resumeRun
        ├─ blocked/terminal 直接返回
        ├─ before_completion：显式 interrupted→running(resume:true)→completed，不重新请求模型/工具
        └─ 其他 resumable：原 Run ID，transition interrupted→running(resume:true)
             从有效 Checkpoint 的完整 messages 恢复；按 historyCursor 补入之后已落盘的消息
             Tool Schema 指纹不一致拒绝；无 Checkpoint（初始化崩溃）明确标记重新组装上下文
             原 Run 的旧 Step 记录保留；恢复模型请求创建新的 model_generation Step（新 sequence）
```

恢复接口为内部 Runtime API：`recoverRun`、`recoverAllRuns`、`scanNonTerminalRuns`、`resumeRun`。Resume 不改变原 Run ID，不重派发已派发/未知操作；不完整工具结果绝不写成“没有执行”。

## 8. Coordinator 生命周期修复

- `run/created` 与 `run/started` 在初始化阶段之前落盘。
- 整个 runtime/Context/Prompt/恢复屏障/用户消息持久化/模型循环/成功收尾都在统一 try/catch/finally 中；初始化失败也持久化 `run/failed`（取消为 `run/cancelling → run/cancelled`）。
- 自行创建的 Runtime 在 finally 关闭；调用方传入的共享 Runtime 不被关闭。
- Tool Journal 在任何退出路径完成状态收尾；异常不会覆盖原始错误而留下未记录终态。
- 成功路径先持久化 `run/completed`，再执行 Hook/发送 Legacy `final`；失败路径绝不发送 completed Final。
- 工具未决/结果未落盘时 Run 进入 `waiting`（`outcome_reconciliation`），不伪装终态。
- Hook 由既有 Hook Registry 捕获异常，不改变 Run/实际结果状态。

## 9. 故障注入（真实子进程 + 真实文件系统）

`tests/phase3-crash-injection.test.mjs` + `tests/helpers/phase3-crash-child.mjs`：

- Event：写第 2 条前崩溃、写一半崩溃、写后崩溃（尾部修复/备份/截断）。
- Checkpoint：原子 rename 前崩溃（留下 `.tmp`）、快照落盘后事件前崩溃（孤立快照不采用）。
- 工具派发：`tool.execute` 内副作用前/后立刻终止子进程；恢复 blocked、Action outcome_unknown、Run waiting、无重复派发/历史。
- 工具结果：结果持久化后崩溃；Crash Recovery + 从 Checkpoint 恢复执行，第二次模型请求包含恢复后的 tool 结果。
- Tool Journal / Observation / History 边界：result_received 前、result_received 后 Observation 前后、History 写入前/后、result_persisted 后 Action 事件前。
- 模型请求：子进程请求挂起时被父进程 SIGKILL；恢复保留原失败 Step，新建 model_generation Step 再次请求模型（非确定性重放）。
- Run 终态：completed 事件前崩溃（before_completion 直接恢复完成），completed 事件后崩溃（terminal skip，不重复事件）。
- 初始化崩溃：Run 仅 created 时恢复为 interrupted，并在无 Checkpoint 下重新组装上下文恢复执行。
- 所有场景使用独立 Node 子进程和真实临时文件，不是 mock 抛异常。

## 10. 测试与验收

- 新增：
  - `tests/phase3-event-store-projection.test.mjs`（5）
  - `tests/phase3-checkpoint.test.mjs`（3）
  - `tests/phase3-lifecycle.test.mjs`（4）
  - `tests/phase3-recovery-unit.test.mjs`（5）
  - `tests/phase3-crash-injection.test.mjs`（9）
- 旧测试全量回归（Phase1/2 范围、Tool Journal/Turn Journal/History/Conversation/Context/MCP/UI 事件等）。
- UI 冒烟仅在共享 Chrome CDP 9235 可连时执行；不可连时如实报告未完成。

## 11. 兼容与已知限制

- 旧 Session JSONL、Conversation State、Context State、Goal/Strategy/Plan、Turn Journal、Tool Journal、Legacy Event Envelope v1 全部保持原格式，无批量迁移/双写旧文件。
- 旧 `events/<sid>.jsonl` 与新 `runs/.../events.jsonl` 分属不同职责，互不替代。
- 本阶段 Run/Step 生命周期事件只覆盖 Run 事实；旧 UI 实时增量（token/thinking/text）不进入 Event Log。
- 崩溃恢复与 `resumeRun` 当前为内部 Runtime API，未自动接入面板/服务器启动扫描；未实现 Phase 4（Session Actor、跨 Session 并发、Child Run、通用 Approval UI、Checkpoint 清理策略等）。
- 恢复时 prepared 的 Action 采用保守策略：不自动派发，按原 Action/providerCallId 关闭为未派发/确认失败并补历史，由模型后续决定是否发起新的工具调用；未知副作用只进入 outcome_reconciliation，等待人工核实。
- 无 Checkpoint 的恢复（仅初始化阶段崩溃）会重新组装 Prompt 并明确标记 `reassembled_after_crash`，不是确定性重放。
