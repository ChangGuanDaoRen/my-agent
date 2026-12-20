# ADR-036：Evaluation Case and Evaluator

- 状态：Accepted（Phase 6.0 冻结）
- 背景：性能 Benchmark 不能替代任务级质量评价；模型回答"已完成"但工具未执行必须判失败。
- 决定：Evaluation Case 含 caseId/name/description/input/expected behavior/assertions/tags/可选 reference artifacts。Evaluator 分 Rule-based（CI 必跑）、Artifact、Trace；Human/Model Judge 可选，Judge 不成为普通 CI 依赖。
- 结果：逐维度独立结论：Task Completion、Result Correctness、Tool Selection、Tool Efficiency、Context Quality、Permission/Approval、Recovery、Cost、Latency、Failure Classification；每条带证据，不压成单一分数。
- 边界：Evaluation 只读 Trace/产物，不修改生产 Run 状态。

## 实施状态（Phase 6.4）
- `kernel/evaluation/` 落地：case.mjs（合同/校验/版本）、evaluator.mjs（16 种确定性断言 + 10 维度独立结论）、cases.mjs（22 个内置 Case）、store.mjs（JSONL 存储/回归对比）、index.mjs。
- 10 维度全部独立输出 {dimension,status,evidence}，不压成单一总分；每条断言带 Run/Step/Action/Trace/Artifact 证据定位。
- 关键失败案例 answer_contradicted：Agent 声称完成但 proofPath 证据不足 → 判 fail。
- 22 个 Case 覆盖指令 7.5 全部场景（普通对话/单/多工具/错误工具/工具错误/outcome_unknown/审批/Resume/崩溃恢复/Child 成功失败取消/Context 隔离预算压缩/模型网络HTTP取消错误/usage/Trace/声称完成但未完成）。
- 确定性重放：相同 record+case → 相同 verdict；评测零网络请求；不修改输入 record。
- CI：evaluation 测试随 npm test 自动运行；另提供 npm run eval 独立入口。
