# Phase 6 实施台账

> 状态：Phase 6.0 审计完成；Phase 6.1 Model Client 真实接入完成。后续子阶段在此逐条记录实际实现、测试读数与未解决问题。
> 架构合同见 `docs/PHASE6-ARCHITECTURE.md`；ADR 见 `docs/adr/ADR-026..037`。

## 审计执行记录（2026-12-20）

### 审阅基线
- main HEAD = `a2d89a8186fdbd3e27d64643aae52f2142a94190`（Phase 6.0 审计时），CI Run 30 npm test 成功。
- Phase 6.1 实施基线 HEAD = `acf48d38206d355e96a86b2408dc59f68462359b`，node v26.13.1。
- 审阅方式：直接读源码与测试，不只读文档；核对了 `docs/ARCHITECTURE.md`、PHASE1..5 全部阶段文档与 ADR-001..025。

### 审计分类汇总
- **A 已进真实执行路径**：模型配置解析、SSE 协议、Agent Loop 模型调用（原直接依赖 chunk 形状）、reasoning/text/tool_call/usage 处理、HTTP/网络/超时/取消错误、非流式 JSON 兜底；Context Manager 的 History/压缩/Pin/分支/恢复；Token 估算与请求前预算门禁；压缩质量评估；Turn Trace、Run Span/Timeline/Tree；性能 Benchmark。
- **B 有模块未接入运行路径**：`kernel/context/sources.mjs` 的 Context Source Registry 与项目文档 Source —— Phase 6.0 时仅 re-export，无生产调用者（Phase 6.2 待接入）。
- **C 只有接口/占位**：统一模型事件合同、Context Item 统一合同、Trace Span ID、任务级 Evaluation。
- **D 需补架构能力**：Model Client 边界与归一化 Result/Error/能力描述/请求关联 ID（Phase 6.1 已完成）；Context Engine 管线与 Projection+Fingerprint（6.2）；Trace Span（6.3）；Evaluation（6.4）。

### 关键风险登记
1. Phase 6.0 时的未提交模型口径改动（`gatewayProvider`/`hy4flash-free`/思考档位 `high`）已在提交 `ea68a1b` 独立处理，不再是基线风险。
2. 全量测试偶发时序抖动：Phase 6.0 基线 `phase4-host-service` 公平轮转 1 项失败，单独跑 3/3 通过；Phase 6.1 全量为 0 失败。持续观察。
3. Windows 账户无法创建符号链接，2 项符号链接测试跳过（既有，非 Phase 6 引入）。
4. `server/models-live.mjs` 有用户未提交改动（思考档位词表归一化 PI_LEVELS/LEVEL_ALIASES），Phase 6.1 未触碰、未混入提交。

## 子阶段进度

| 子阶段 | 状态 | 实际实现 | 测试 | 提交 |
|---|---|---|---|---|
| 6.0 审计与合同 | 完成 | PHASE6-ARCHITECTURE + 本文件初版 + ADR-026..037 | 基线 npm test | `26b679a` |
| 6.1 Model Client | 完成 | `kernel/model-client/`（client/events/errors/index）；Agent Loop / Compressor / Narrate / SessionTitle 全部迁移；归一化事件（含 requestId/provider/model/at）、tool_call.completed、错误白名单、能力三态、generate 流式聚合 | model-client.test 18/18 + phase6-compressor 4/4 + 相关回归；全量 622/620pass/2skip | `3c53a35`，CI Run 33 success |
| 6.2 Context Engine | 完成 | `kernel/context/engine/`（items/pipeline/projection/index）；接入 run-coordinator 真实路径，产出 `context/projection` 与 `model/generation` 关联事件；Source Registry 经 collectFromSources 进入选择层 | phase6-context-engine 12/12 + phase6-context-engine-integration 3/3；全量 637/635pass/2skip | `c68ab52`，CI Run 34 success |
| 6.3 Trace | 完成 | `server/trace.mjs` 新增 `buildUnifiedTrace`（稳定 traceId/spanId/parentSpanId/kind/attributes/links/incomplete），覆盖 model_generation/context_projection/action/approval/observation/interruption/resume/child_run/step/run；API trace 端点增 unifiedTrace 字段（旧字段不动） | phase6-trace-spans 8/8 + 旧 trace 测试 15/15；全量 645/643pass/2skip | `2f1d45c`，CI Run 35 success |

## Phase 6.3 实施细节（本批次）

### 修改前状态
- `server/trace.mjs` 有 buildRunSpans/Timeline/Tree，但 Span 无 traceId/spanId/parentSpanId，无 Model Generation/Context Projection Span。

### 解决的架构问题
- 从 Run Event Log 只读构建统一 Span 树，不新增事实存储；traceId=runId，spanId 基于 kind+业务键稳定哈希（不随机、不依赖查询次数）。
- 覆盖全部要求 kind；父子关系明确（context/model 挂 step、approval/observation 挂 action、child_run 用 links 关联 parent，不靠时间推断）。
- 脱敏：attributes 只保留白名单字段（身份/ID/计数/时间/状态），usage 只留计数，不含密钥/正文/敏感参数。
- 无终态事件不伪装 completed，记入 incomplete。
- 兼容：旧 buildRunSpans/Timeline/Tree 与 API 字段原样保留，仅新增 unifiedTrace 字段。

### 修改文件
- 改 `server/trace.mjs`、`server/api.mjs`；新增 `tests/phase6-trace-spans.test.mjs`（8 项）。

### 完整 npm test
- 第一次 645/642pass/1fail/2skip（phase5-child-advanced 公平时序抖动，单独连跑 3/3 通过）；第二次 645/643pass/0fail/2skip。属既有抖动，未放宽断言。

### 未解决 / 已知边界
- step span 用通用 kind='step'（stepKind 保留原始类型），model_generation 专指模型生成事件 span。
- policy_evaluation span 尚未单独生成（当前 approval 决策已含 policyVersion/fingerprint 属性）。
| 6.4 Evaluation | 完成 | `kernel/evaluation/`（case/evaluator/cases/store/index）；22 个内置 Case（覆盖 7.5 全部场景含「声称完成但未完成」）；10 维度独立结论+证据；JSONL 隔离存储+回归对比；`npm run eval`；随 npm test 进 CI | phase6-evaluation 9/9；全量 654/652pass/2skip | `73379fe`，CI Run 36 success |

## Phase 6.4 实施细节（本批次）

### 修改前状态
- 无 evaluation 模块；benchmarks/ 只做性能测量；无任务级质量评测。

### 解决的架构问题
- 建立与 Benchmark 分离的任务级 Evaluation：Case 版本化、断言确定性、Evaluator 逐维度独立结论（不压成单一分数）、每条带证据引用。
- 关键失败案例「Agent 声称完成但产物证明未完成」有专门断言 answer_contradicted。
- 22 个内置 Case 覆盖指令 7.5 全部 20 类场景。
- Result 用 JSONL 追加存储于独立目录，不写生产 Run Event Log，不覆盖历史，支持 base/target 回归对比。
- Replay 区分：相同持久化快照 → 相同断言（确定性重放）；评测不重新请求模型，不伪装历史结果。
- CI 安全：评测零网络请求，随 npm test 自动进入 CI；新增 npm run eval 独立入口。

### 修改文件
- 新增 `kernel/evaluation/{case,evaluator,cases,store,index}.mjs`、`tests/phase6-evaluation.test.mjs`；改 `package.json`。

### 完整 npm test
- 654 tests / 652 pass / 0 fail / 2 skipped / 87846ms（Windows 10 LTSC x64, node v26.13.1）。

### 未解决 / 已知边界
- Evaluator 消费的 record 目前由测试直接构造（真实领域快照形状）；未实现从真实 Run Event Log 到 record 的自动适配 CLI（可选后续）。
- Human/Model Judge 未实现（可选，非 CI 必需，符合合同）。
- Artifact Evaluator 通过 artifact_exists 断言覆盖，未单独成模块。

## Phase 6.2 实施细节（本批次）

### 修改前状态
- Context Manager / Budget / Compressor / Sources 各自存在，但 Sources 只有 re-export、无生产调用者；无 Typed Item / Pipeline / Projection。

### 解决的架构问题
- 建立与 Context Manager 职责分离的 Context Engine：只做选择+投影，不复制 History/压缩/Pin/Branch。
- Typed Context Item 有完整字段、稳定 ID（不依赖数组位置/随机）、三态信任、kind 默认策略、结构化内容保真。
- Pipeline 分步可测：collect→normalize→scope→trust→rank→conflict→budget→compress/retain→project；Scope 先于内容，Child 不读 Parent run/step 私有。
- Projection 带稳定 fingerprint（有序 itemRefs+内容哈希+配置+版本），记录 selected/omitted reason、预算分解。
- 真实接入：run-coordinator 从 Source Registry 收集外部上下文（默认无配置时行为不变），生成 `context/projection` 事件，model step 生成 `model/generation` 事件关联 requestId 与 projectionId。

### 修改文件
- 新增 `kernel/context/engine/{items,pipeline,projection,index}.mjs`；改 `kernel/runtime/run-coordinator.mjs`。
- 新增 `tests/phase6-context-engine.test.mjs`（12 项）、`tests/phase6-context-engine-integration.test.mjs`（3 项）。

### 复用旧模块
- `budget.mjs` 的 evaluateRequestBudget 仍是最终门禁（Context Engine 的选择层预算不替代它）；`tokens.mjs` 估算；`sources.mjs` 的 Registry/project-docs Source 真正接入；`createContextItem` 复用 estimateTextTokens。

### 完整 npm test
- 第一次 637/634pass/1fail/2skip（phase5-child-advanced 公平时序抖动，单独跑 7/7 通过）；第二次 637/635pass/0fail/2skip。属既有全量并发抖动，未放宽任何断言。

### 未解决 / 已知边界
- Context Engine 选择层预算是独立分配（默认窗口 25%），最终仍由 evaluateRequestBudget 把关；两段预算口径需在后续统一文档中说明。
- task item 目前只放 taskId 摘要，未读取 Goal/Strategy/Plan 正文（避免复制职责）；Phase 6.4 可按需扩展。

## Phase 6.1 实施细节（本批次）

### 修改前状态
- `kernel/model-client/` 四模块已存在，但只有测试消费，无生产调用者。
- Agent Loop / Compressor / Narrate / SessionTitle 直接 `streamChat`，逐 chunk 解析。

### 解决的架构问题
- Model Client 成为所有生产模型生成的统一入口；底层 `llm.mjs` 保留为协议 Adapter。
- 统一事件补齐 requestId/provider/model/at 关联字段；实现 tool_call.completed。
- 错误分类对象过安全白名单（剥离 apiKey/headers/任意上游对象）；能力描述改三态（true/false/unknown），不臆测。
- 修复工具描述被 Model Client 与 llm.mjs 双重 wire 化的隐患。
- generate() 支持 onEvent/keepEvents，避免摘要类调用缓存全量事件。

### 关键接口/数据流变化
- `runModelGeneration` 返回值新增 `modelRequestId`（供 Trace 关联，6.3 用）。
- Agent Loop 通过 `transformMessages` 注入 `messagesForWire`，兼容逻辑不被绕过；不直接 import streamChat。
- 终止事件 response.failed/cancelled 转回 Coordinator 可识别的抛出（AbortError / 带 message 的 Error），不伪装空回答。

### 复用旧模块
- `kernel/llm.mjs` 的 streamChat / endpointOf / SSE 解析原样保留为 Adapter。
- `messagesForWire` / `parseArgs` / `persistedToolCalls` / `withReasoning` 原样复用。
- Compressor 的 `governToolOutput` 工具输出治理、usage 结构原样复用。

### 新增测试
- `tests/model-client.test.mjs` 扩到 18 项（事件关联、tool_call.completed、能力三态、错误白名单、工具不双重 wire 化）。
- `tests/phase6-compressor-model-client.test.mjs` 4 项（摘要/usage/provider、失败保留、取消抛出、工具输出治理）。

### 完整 npm test
- 622 tests / 620 pass / 0 fail / 2 skipped / 64451ms（Windows 10 LTSC x64, node v26.13.1）。
- CI Run 33（github action `50597631372`）：`npm test` success，conclusion success（2026-12-20T07:42:40Z）。

### 未解决 / 已知边界
- `response.failed` 的 HTTP 状态码未单独透传（保留在 error.message 中），如 Trace 需要可做后续增强。
- generate() 默认 keepEvents=true 仍缓存事件；仅摘要/旁白/标题类调用传 keepEvents=false。
- Evaluation / Trace / Context Engine 尚未实施，modelRequestId 暂未被消费。

## 每阶段检查清单
- [x] 6.1 相关测试通过；完整 `npm test` 通过
- [x] 6.1 Windows / Node 26 验证
- [x] 6.1 无第三方运行时依赖
- [x] 6.1 旧数据/API/UI 兼容（tool_pending/reasoning/first_token 语义原样保留）
- [x] 6.1 无权限回归、无历史数据损坏
- [x] 6.1 文档与 ADR 更新
- [x] 6.1 Git diff 检查，无无关文件混入（用户 models-live.mjs 改动未纳入）
