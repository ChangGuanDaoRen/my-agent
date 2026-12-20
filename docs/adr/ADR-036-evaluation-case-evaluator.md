# ADR-036：Evaluation Case and Evaluator

- 状态：Accepted（Phase 6.0 冻结）
- 背景：性能 Benchmark 不能替代任务级质量评价；模型回答"已完成"但工具未执行必须判失败。
- 决定：Evaluation Case 含 caseId/name/description/input/expected behavior/assertions/tags/可选 reference artifacts。Evaluator 分 Rule-based（CI 必跑）、Artifact、Trace；Human/Model Judge 可选，Judge 不成为普通 CI 依赖。
- 结果：逐维度独立结论：Task Completion、Result Correctness、Tool Selection、Tool Efficiency、Context Quality、Permission/Approval、Recovery、Cost、Latency、Failure Classification；每条带证据，不压成单一分数。
- 边界：Evaluation 只读 Trace/产物，不修改生产 Run 状态。
