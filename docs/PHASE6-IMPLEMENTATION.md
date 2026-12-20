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
| 6.1 Model Client | 完成 | `kernel/model-client/`（client/events/errors/index）；Agent Loop / Compressor / Narrate / SessionTitle 全部迁移；归一化事件（含 requestId/provider/model/at）、tool_call.completed、错误白名单、能力三态、generate 流式聚合 | model-client.test 18/18 + phase6-compressor 4/4 + 相关回归；全量 622/620pass/2skip | 本批次待提交 |
| 6.2 Context Engine | 待实施 | — | — | — |
| 6.3 Trace | 待实施 | — | — | — |
| 6.4 Evaluation | 待实施 | — | — | — |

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
