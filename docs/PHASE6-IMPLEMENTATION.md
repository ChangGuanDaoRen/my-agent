# Phase 6 实施台账

> 状态：Phase 6.0 完成（审计与合同冻结）。后续子阶段在此逐条记录实际实现、测试读数与未解决问题。
> 架构合同见 `docs/PHASE6-ARCHITECTURE.md`；ADR 见 `docs/adr/ADR-026..037`。

## 审计执行记录（2026-12-20）

### 审阅基线
- main HEAD = `a2d89a8186fdbd3e27d64643aae52f2142a94190`，CI Run 30 npm test 成功。
- 审阅方式：直接读源码与测试，不只读文档；核对了 `docs/ARCHITECTURE.md`、`PHASE1..5` 全部阶段文档与 ADR-001..025。

### 审计分类汇总
- **A 已进真实执行路径**：模型配置解析、SSE 协议、Agent Loop 模型调用（但直接依赖 chunk 形状）、reasoning/text/tool_call/usage 处理、HTTP/网络/超时/取消错误、非流式 JSON 兜底；Context Manager 的 History/压缩/Pin/分支/恢复；Token 估算与请求前预算门禁；压缩质量评估；Turn Trace、Run Span/Timeline/Tree；性能 Benchmark。
- **B 有模块未接入运行路径**：`kernel/context/sources.mjs` 的 Context Source Registry 与项目文档 Source —— 仅在 `context/index.mjs` 被 re-export，无生产调用者。
- **C 只有接口/占位**：统一模型事件合同（response.started 等）、Context Item 统一合同（只散落于 source 的自由形状）。
- **D 需补架构能力**：Model Client 边界与归一化 Result/Error/能力描述/请求关联 ID；Context Engine 管线与 Context Projection+Fingerprint；Trace Span 的 traceId/spanId/parentSpanId 与 Model Generation/Context Projection Span；任务级 Evaluation（Case/Evaluator/Result/Reporter）。

### 关键风险登记
1. 工作区有未提交模型口径改动（`gatewayProvider`/`hy4flash-free`/思考档位 `high`，涉及 model/llm/agent-loop/compressor/api 等）。归属未确认；Phase 6 实施前须先厘清，不得覆盖或混入提交。
2. 全量测试偶发时序抖动：本基线 `phase4-host-service` 公平轮转 1 项失败，单独跑 3/3 通过；非 Phase 6 引入。
3. Windows 账户无法创建符号链接，2 项符号链接测试跳过（既有）。

## 子阶段进度

| 子阶段 | 状态 | 实际实现 | 测试 | 提交 |
|---|---|---|---|---|
| 6.0 审计与合同 | 完成 | 本文件 + PHASE6-ARCHITECTURE + ADR-026..037 | 基线 npm test（见风险 2） | 待提交 |
| 6.1 Model Client | 模块层已完成，调用者迁移待确认 | `kernel/model-client/`（client/events/errors/index），12 项测试；Agent Loop/Compressor 迁移未做（见基线风险 1） | model-client.test 12/12 | 待提交 |
| 6.2 Context Engine | 待实施 | — | — | — |
| 6.3 Trace | 待实施 | — | — | — |
| 6.3 Evaluation | 待实施 | — | — | — |

## 每阶段检查清单（实施时逐条勾选）

- [ ] 相关测试通过；完整 `npm test` 通过
- [ ] Windows / Node 26 验证
- [ ] 无第三方运行时依赖
- [ ] 旧数据/API/UI 兼容
- [ ] 无权限回归、无历史数据损坏
- [ ] 文档与 ADR 更新
- [ ] Git diff 检查，无无关文件混入
