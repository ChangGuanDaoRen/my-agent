# ADR-037：Evaluation Result Storage

- 状态：Accepted（Phase 6.0 冻结）
- 背景：评测结果需要可追溯、可回归，但不能引入数据库或污染生产数据。
- 决定：Evaluation Result 用 JSON/JSONL 存于 `benchmarks/`/`tests/evaluation/` 约定目录，每次运行生成 runId、时间戳、case 结果数组（每维度结论+证据）、Trace 引用、base case 版本。真实模型抽样评测与普通 CI 分离。
- 结果：形成回归基准（baseline/last-run 对照），CI 以确定性 Rule-based 为主。
- 边界：不写生产 Run Event Log；结果文件可重建、可对比，不做破坏性覆盖历史。

## 实施状态（Phase 6.4）
- store.mjs 用 appendEvaluationRun 以 JSONL 追加（evaluation-results.jsonl），每次运行带 evaluationRunId/时间戳/case 结果数组；不覆盖历史。
- readEvaluationResults 坏行单独计数、不静默吞掉；compareEvaluationRuns 按 caseId 对比两个 runId，输出 regressions/improvements，支持版本间任务质量变化比较。
- 存储目录独立于生产 Run 数据；不写 Run Event Log；测试用临时目录隔离。

## Batch 7 说明（2026-12-20）
- Evaluation Record 在内存中派生（record-from-run.mjs），评测结果仍由 `appendEvaluationRun` 以 JSONL 追加保存，不覆盖历史；`npm run eval` 覆盖 Phase 6.4 + Batch 7 的真实 Run 适配测试。
- 评测不写入生产 Run Event Log / 不修改生产文件（record 为只读快照）。
