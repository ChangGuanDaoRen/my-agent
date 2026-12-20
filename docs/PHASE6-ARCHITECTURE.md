# Phase 6 架构合同：Model Client / Context Engine / Trace / Evaluation

> 状态：**Phase 6.0 审计与合同冻结**（2026-12-20）。本文是架构合同，不是完成报告；标注「待实施」的能力不得视为已交付。
> 基线：main `a2d89a8186fdbd3e27d64643aae52f2142a94190`（Phase 5.7 完成，CI Run 30 npm test 成功）。

## 0. 本阶段边界

Phase 6 只完善 Agent 智能基础设施，不重做 Phase 1–5 已冻结的 Durable Run Runtime。以下机制保持原样、不得绕过：Run Event Log（唯一事实源）、Projection（可重建）、Checkpoint（恢复快照）、Tool Journal/Event 协调、Session Actor/Scheduler、Invocation Context、Runtime Pool/Lease、Run Owner/Owner Epoch/Fencing、Interruption/Approval/Resume、Child Run、JSONL 文件持久化、Conversation Branch、Context Manager 的压缩/Pin/分支能力、Model Gateway 单一策略、Prompt Composer。

## 1. 审计结论（以最新 main 源码为准）

审计把每项能力分为四档：**A=已进入真实执行路径**；**B=有模块但未接入运行路径**；**C=只有接口/占位**；**D=需补架构能力**。

### 1.1 Model 层

| 能力 | 档 | 证据 |
|---|---|---|
| 模型配置解析 `loadModel/normalizeModelFields/resolveRole` | A | `kernel/model.mjs`，被 run-coordinator / compression / assistant 调用 |
| 底层 SSE 协议 `streamChat` / `readSse` | A | `kernel/llm.mjs`，`DEFAULT_TIMEOUT_MS=0` 空闲超时语义 |
| Agent Loop 调模型 | A | `kernel/runtime/agent-loop.mjs:57` 直接调 `streamChat`，逐 chunk 解析 thinking/text/tool_call/usage |
| reasoning（reasoning_content/reasoning）| A | `llm.mjs` 与 `agent-loop.mjs` 均处理 |
| reasoning_summary | A | 同上 |
| tool_call 按 index 增量合并 | A | `agent-loop.mjs` 的 `calls Map` |
| usage 末帧 | A | `agent-loop.mjs` 的 `lastUsage` |
| HTTP 401 / 5xx / 网络 / 超时 / 取消 | A | `llm.mjs` 的 `LLM_UNAUTHORIZED`/`LLM_HTTP_*`/`LLM_NETWORK`/`LLM_TIMEOUT`/AbortError |
| 非流式 JSON 兜底 | A | `llm.mjs` content-type 分支 |
| 统一 Model Client 边界 | **D** | 无 `kernel/model-client/`；Agent Loop 与 Compressor 各自直接调 `streamChat` |
| 稳定请求关联 ID / 归一化 Result / 能力描述对象 | **D** | 无 |
| 模型事件归一化（response.started 等） | **C** | 只有底层 chunk 形状，无统一事件合同 |

**关键问题**：Agent Loop 直接依赖 `streamChat` 的 chunk 形状（`chunk.type === 'thinking'/'text'/'tool_call'/'usage'`）；`compressor.mjs:41` 也直接消费同一 chunk 形状。两处重复解析，协议变更需同步改两处（D）。

### 1.2 Context 层

| 能力 | 档 | 证据 |
|---|---|---|
| Canonical History / 压缩块 / Pin / 分支 / 恢复 | A | `kernel/context/manager.mjs`（1107 行，20+ 导出），`store.mjs` version=2 |
| Token 估算（`TOKEN_SOURCE_ESTIMATE`/`TOKEN_SOURCE_USAGE`） | A | `tokens.mjs`，已明确区分估算与真实 usage |
| 请求前预算门禁 `evaluateRequestBudget` | A | `budget.mjs`，run-coordinator 调用 |
| 压缩质量评估 `quality.mjs` | A | manager/测试引用 |
| Context Source Registry / 项目文档 Source | **B** | `sources.mjs` 完整实现，但运行时仅在 `context/index.mjs` 被 re-export，**无任何生产调用者** |
| Context Item 统一领域合同 | **C/D** | source retrieve 返回自由形状 `{text,ref,title,score}`，无统一 `contextItemId/kind/scope/trust/priority/tokenCost/...` |
| Context Projection（含 fingerprint、selected/omitted reasons） | **D** | 无 |
| Context Scope / Trust 过滤进入模型输入 | **D** | trustLevel 只在 Source 元数据里，未参与选择 |

**关键边界**：`manager.mjs` 维护"原始会话历史及压缩投影"，不能复制；新 Context Engine 负责"跨来源 Item 的选择/排序/预算/最终 Model Input Projection"，二者通过稳定接口连接。Prompt Composer 继续负责系统提示词与既有 Section，不并入 Context Engine。

### 1.3 Trace / Evaluation 层

| 能力 | 档 | 证据 |
|---|---|---|
| Turn Trace（旧 UI 协议） | A | `server/turn-events.mjs` envelope v1 |
| Run Trace / Span / Timeline / Run Tree | A | `server/trace.mjs` `buildRunSpans`/`buildRunTimeline`/`buildRunTree` |
| Span 含 runId/stepId/actionId/approvalId/childRunId | A（部分）| `buildRunSpans` 已含这些字段，但**无 traceId/spanId/parentSpanId** |
| Model Generation / Context Projection Span | **D** | 无 model_generation span（model step 只标 kind=model），无 context_projection span |
| 性能 Benchmark | A | `benchmarks/`（baseline/last-run/run.mjs/manual） |
| 任务级 Evaluation Case / Evaluator / Result | **D** | 无 `tests/evaluation/`、无 `kernel/evaluation/` |

**关键区分**：Run Event Log 是事实源；Trace 是只读诊断投影；Benchmark（性能）与 Evaluation（任务质量）是两套不同关注点，不得混为一谈。

### 1.4 尚未验证的风险

- 工作区存在未提交的模型口径改动（`gatewayProvider`/`hy4flash-free`/思考档位 `high`，涉及 `model.mjs`/`llm.mjs`/`agent-loop.mjs`/`compressor.mjs`/`api.mjs` 等）。本阶段审计以 HEAD 为准，但实施时需先与用户确认这批改动的归属，不得覆盖或混入 Phase 6 提交。
- 全量测试偶发时序抖动（本轮基线 `phase4-host-service` 公平轮转 1 项失败，单独跑 3/3 通过），非 Phase 6 引入。
- 2 项符号链接测试因 Windows 账户权限跳过（既有）。

## 2. 合同冻结：模块复用表

| 现有模块 | 处理方式 |
|---|---|
| Context Manager（`manager.mjs`） | 保留并演进：维护 History/压缩/Pin/分支；不复制进 Context Engine |
| Context Budget（`budget.mjs`） | 保留并扩展：作为 Context Engine 的预算门禁 |
| Context Source Registry（`sources.mjs`） | 保留并真正接入 Context Pipeline |
| Prompt Composer | 保留：系统提示词与 Section；逐步消费 Context Projection |
| `llm.mjs` | 保留为底层协议 Adapter（`streamChat` 兼容入口） |
| Agent Loop | 保留模型决策职责；改为依赖 Model Client |
| Run Coordinator | 继续拥有执行生命周期控制权 |
| Run Event Log | 保持唯一 Run 事实来源 |
| Run Projection | 保持可重建派生状态 |
| Checkpoint | 保持可恢复状态快照 |
| Turn Journal | 保留兼容职责，明确与 Run 的关联 |
| Legacy Event Adapter | 保留兼容层，逐步减少内部依赖 |

## 3. 接口合同（Phase 6.1 起实施）

### 3.1 Model Client（`kernel/model-client/`）

- `createModelClient({ config })` → client。
- `client.generate(request)` → 聚合结果（非流式）；`client.stream(request)` → 归一化事件异步迭代器。
- `normalizeRequest(config, input)`：合并 Model Configuration 与调用参数，不复制密钥。
- `normalizeModelEvent(rawEvent)`：底层 chunk → 统一事件。
- `normalizeModelError(cause)`：`network|http|auth|protocol|malformed|timeout|cancelled|provider` 分类，保 cause、不泄密钥。
- 统一事件：`response.started`/`reasoning.delta`/`reasoning_summary.delta`/`text.delta`/`tool_call.started`/`tool_call.delta`/`tool_call.completed`/`usage.updated`/`response.completed`/`response.failed`/`response.cancelled`。
- Result：responseId、assistantMessage、toolCalls、usage、finishReason、provider/model identity、timing、安全过滤后的 diagnostics。
- 能力描述来源于 `models.json`/provider/model 配置，不臆测。
- 保留 `streamChat`，Agent Loop 与 Compressor 迁移后有测试证明才标记为兼容层。

### 3.2 Typed Context Engine（`kernel/context/engine/`）

- Context Item：contextItemId、kind（identity/session/task/working/historical/retrieved/runtime）、source、scope（agent/session/task/run/step）、trustLevel（trusted/verified/unverified/external）、priority、createdAt/updatedAt、content 或 contentRef、tokenCost、compressionPolicy、retrievalPolicy、metadata。
- 管线：collect → normalize → scope filter → trust evaluate → relevance/priority/freshness rank → conflict resolve → budget allocate → compression/retention → projection。
- `projectContext()` → Context Projection：projectionId、runId、stepId/modelGenerationId、itemRefs、sourceRefs、selected/omitted reasons、estimatedTokens、budget breakdown、version、fingerprint。
- 估算与真实 usage 分列；估算不冒充 tokenizer 真值。
- 不复制 Context Manager 的 History/压缩/Pin/分支；通过接口取 active history projection。
- 不把普通对话变成 Task；Goal/Strategy/Plan 只读取摘要。
- Scope 隔离：Session 间、Child/Parent Run 私有上下文、Task 关联均有测试。

### 3.3 Trace Span（`kernel/runtime/trace/` 或 `server/trace.mjs` 演进）

- Span：traceId、spanId、parentSpanId、name、kind、startTime、endTime、status、attributes、links；业务字段 runId/stepId/actionId/observationId/approvalId/childRunId/modelGenerationId/contextProjectionId 按需。
- kind：run/model_generation/context_projection/action/policy_evaluation/approval/observation/interruption/resume/child_run。
- 从 Run Event Log 只读重建；不新增事实存储；不改 Run 状态。
- 旧 Turn Trace 字段保持兼容；Trace 不含密钥/凭据/完整模型正文。

### 3.4 Evaluation（`kernel/evaluation/` + `benchmarks/` + `tests/evaluation/`）

- Case：caseId、name、description、input、expected behavior、assertions、tags、可选 reference artifacts。
- Evaluator：rule-based（CI 必跑）、artifact、trace；human / model-judge 可选，不阻塞普通 CI。
- Result：逐维度独立结论（Task Completion、Result Correctness、Tool Selection、Tool Efficiency、Context Quality、Permission/Approval、Recovery、Cost、Latency、Failure Classification），不压成单一分数；每条带证据。
- Evaluation 不修改生产 Run 状态。

## 4. 实施顺序

Phase 6.0（本阶段，审计+ADR）→ 6.1 Model Client → 6.2 Context Engine → 6.3 Trace → 6.3 Evaluation。每子阶段独立测试、完整 npm test、独立提交。若需调整顺序，先说明依赖原因。

## 5. 迁移与非破坏原则

- 不做破坏性数据迁移；旧 JSONL/Context State/Checkpoint/Tool Journal/Turn Journal/Turn Events/Goal 全部保留。
- 新结构带 version；旧路径通过兼容 Adapter 继续工作。
- 不引入第三方运行时依赖、不引入数据库/向量库/框架。
- 不改变 `HOST_TIMEOUT_MS=0`、`DEFAULT_MAX_STEPS=Infinity`、`TOOL_REPEAT_LIMIT=Infinity`、`TOOL_CONSECUTIVE_LIMIT=Infinity`。
